import path from 'node:path'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { threadId } from 'node:worker_threads'
import type { Database } from '../db'
import { generateSnowflake } from '../snowflake'
import {
  isSnowflakeString,
  readBulkDeleteEntries,
} from '../validators/bulk-delete'
import {
  isRestFaultChannelEdit,
  isRestFaultGuildChannelCreatePath,
  isRestFaultApplicationScoped,
  isRestFaultBulkDelete,
  isRestFaultGuildLeave,
  isRestFaultPagePath,
  normalizeRestFaultQuery,
  parseRestFaultApplicationCommandSelector,
  parseRestFaultInteractionSelector,
  type RestFaultRequest,
} from '../validators/rest-fault'

/** Stored fault counters retained after exhaustion until cancellation or reset. */
export interface RestFault extends RestFaultRequest {
  id: string
  guild_id: string
  channel_id: string | null
  remaining: number
  consumed: number
  /** Present only for explicit bounded modes. */
  state?: 'armed' | 'delaying' | 'holding' | 'exhausted' | 'expired'
  expires_at?: string
  outcomes?: RestFaultOutcomes
}

/** SQLite representation; legacy selectors use an empty query key. */
interface StoredRestFault extends Omit<
  RestFault,
  'query' | 'expires_at' | 'outcomes'
> {
  query: string
  options: string
  outcomes: string
  expires_at: number
  owner_token: string | null
  pending_owners: string
}

/** Completed and in-flight attempt evidence for explicit fault modes. */
export interface RestFaultOutcomes {
  pending: number
  delayed: number
  held: number
  responded: number
  cancelled: number
  disconnected: number
}

/** Creates independent zeroed counters for a bounded control. */
function emptyOutcomes(): RestFaultOutcomes {
  return {
    pending: 0,
    delayed: 0,
    held: 0,
    responded: 0,
    cancelled: 0,
    disconnected: 0,
  }
}

/** How one live attempt ended. */
type AttemptOutcome = 'responded' | 'cancelled' | 'disconnected'

/** Resources for one delayed or held attempt, removed as soon as it finishes. */
interface PendingAttempt {
  id: string
  /** Release count of the control when a held attempt entered its hold. */
  releases?: number
  finish: (outcome: AttemptOutcome) => void
  timer?: ReturnType<typeof setTimeout>
  onAbort?: () => void
}

/** Runtime identities are retained only while they own live resources. */
const activeOwners = new Map<string, RestFaultRuntime>()

/** Persisted resource owner, never exposed by the control API. */
interface PendingOwner {
  pid: number
  /** Thread of that process holding the waits; `0` is the main thread. */
  thread?: number
  count: number
  /** Held attempts that no release has counted yet. */
  unreleased?: number
}

/** Whether a release committed since a held attempt entered covers it. */
function isReleased(
  attempt: PendingAttempt,
  releases: number | undefined
): boolean {
  return (
    attempt.releases !== undefined &&
    releases !== undefined &&
    releases > attempt.releases
  )
}

/** How long past its control's lifetime another thread's wait stays trusted. */
const FOREIGN_THREAD_GRACE_MS = 5000

/**
 * Checks whether a persisted owner can still hold a wait, without signalling
 * its process. Another thread of this process cannot be observed, so it is
 * trusted until shortly after the control's lifetime, which bounds every wait.
 */
function ownerIsAlive(
  id: string,
  owner: PendingOwner,
  expiresAt: number
): boolean {
  if (owner.pid === process.pid)
    return owner.thread === undefined || owner.thread === threadId
      ? (activeOwners.get(id)?.ownsPending() ?? false)
      : Date.now() < expiresAt + FOREIGN_THREAD_GRACE_MS
  try {
    process.kill(owner.pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Recovers abandoned waits while preserving live owners on other connections.
 * Abandoned waits are cancelled, except holds a release had already counted.
 */
export function recoverRestFaultOutcomes(db: Database): void {
  db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, outcomes, pending_owners, expires_at,
        json_extract(options, '$.mode') AS mode FROM test_rest_faults
      WHERE COALESCE(json_extract(outcomes, '$.pending'), 0) > 0`
      )
      .all() as {
      id: string
      outcomes: string
      pending_owners: string
      expires_at: number
      mode: string | null
    }[]
    for (const row of rows) {
      const outcomes = {
        ...emptyOutcomes(),
        ...JSON.parse(row.outcomes),
      } as RestFaultOutcomes
      const owners = JSON.parse(row.pending_owners) as Record<
        string,
        PendingOwner
      >
      const live: Record<string, PendingOwner> = {}
      let pending = 0
      let released = 0
      for (const [id, owner] of Object.entries(owners)) {
        if (!ownerIsAlive(id, owner, row.expires_at)) {
          if (row.mode === 'hold')
            released += owner.count - (owner.unreleased ?? 0)
          continue
        }

        live[id] = owner
        pending += owner.count
      }
      if (pending === outcomes.pending) continue
      outcomes.responded += released
      outcomes.cancelled += outcomes.pending - pending - released
      outcomes.pending = pending
      db.prepare(
        'UPDATE test_rest_faults SET outcomes = ?, pending_owners = ? WHERE id = ?'
      ).run(JSON.stringify(outcomes), JSON.stringify(live), row.id)
    }
  }).immediate()
}

/** Owns only live request resources; configuration and counters stay in SQLite. */
export class RestFaultRuntime {
  private pending = new Set<PendingAttempt>()
  private ownerId = randomUUID()
  private monitor?: ReturnType<typeof setInterval>
  private databaseKey: Database | string
  isClosed = false

  /** Associates resources with the existing database-scoped fault system. */
  constructor(private db: Database) {
    this.databaseKey = db
    if (db.name && db.name !== ':memory:') {
      try {
        this.databaseKey = realpathSync(db.name)
      } catch {
        // SQLite connections can outlive unlinked database files.
        this.databaseKey = path.resolve(db.name)
      }
    }
  }

  /** Distinguishes a live local resource owner from a crashed/closed connection. */
  ownsPending(): boolean {
    return this.db.open && this.pending.size > 0
  }

  /**
   * Updates counters and pending ownership in one SQLite transaction.
   * `unreleased` changes how many of this owner's holds a release can count.
   */
  record(
    id: string,
    changes: Partial<RestFaultOutcomes>,
    unreleased = 0
  ): void {
    if (!this.db.open) return
    this.db
      .transaction(() => {
        this.db
          .prepare(
            `UPDATE test_rest_faults SET outcomes = json_set(outcomes,
      '$.pending', COALESCE(json_extract(outcomes, '$.pending'), 0) + ?,
      '$.delayed', COALESCE(json_extract(outcomes, '$.delayed'), 0) + ?,
      '$.held', COALESCE(json_extract(outcomes, '$.held'), 0) + ?,
      '$.responded', COALESCE(json_extract(outcomes, '$.responded'), 0) + ?,
      '$.cancelled', COALESCE(json_extract(outcomes, '$.cancelled'), 0) + ?,
      '$.disconnected', COALESCE(json_extract(outcomes, '$.disconnected'), 0) + ?)
      WHERE id = ?`
          )
          .run(
            changes.pending ?? 0,
            changes.delayed ?? 0,
            changes.held ?? 0,
            changes.responded ?? 0,
            changes.cancelled ?? 0,
            changes.disconnected ?? 0,
            id
          )
        if (!changes.pending) return
        const ownerPath = `$."${this.ownerId}"`
        this.db
          .prepare(
            `UPDATE test_rest_faults SET pending_owners =
          CASE WHEN COALESCE(json_extract(pending_owners, ?), 0) + ? <= 0
          THEN json_remove(pending_owners, ?)
          ELSE json_set(pending_owners, ?, json_object('pid', ?, 'thread', ?,
            'count', COALESCE(json_extract(pending_owners, ?), 0) + ?,
            'unreleased',
            COALESCE(json_extract(pending_owners, ?), 0) + ?)) END
          WHERE id = ?`
          )
          .run(
            ownerPath + '.count',
            changes.pending,
            ownerPath,
            ownerPath,
            process.pid,
            threadId,
            ownerPath + '.count',
            changes.pending,
            ownerPath + '.unreleased',
            unreleased,
            id
          )
      })
      .immediate()
  }

  /** Cancels live handlers immediately after their scope/control is removed. */
  prune(): void {
    for (const owner of activeOwners.values()) {
      if (owner.databaseKey !== this.databaseKey) continue
      if (owner.db.open) owner.pruneOwn()
      else owner.shutdown(false)
    }
  }

  /** Checks only this connection's resources after shared-file changes. */
  private pruneOwn(): void {
    for (const attempt of this.pending) {
      const row = this.db
        .prepare(
          'SELECT expires_at, releases FROM test_rest_faults WHERE id = ?'
        )
        .get(attempt.id) as { expires_at: number; releases: number } | undefined
      if (!row || row.expires_at <= Date.now()) attempt.finish('cancelled')
      else if (isReleased(attempt, row.releases)) attempt.finish('responded')
    }
  }

  /**
   * Records the end of a live attempt. A release committed before it wins over
   * a disconnect, expiry or shutdown that this process observes afterwards.
   * An attempt that recovery already accounted for is not counted again.
   */
  private leave(attempt: PendingAttempt, outcome: AttemptOutcome): void {
    if (!this.db.open) return
    this.db
      .transaction(() => {
        const control = this.db
          .prepare(
            `SELECT releases, json_extract(pending_owners, ?) AS reserved
            FROM test_rest_faults WHERE id = ?`
          )
          .get(`$."${this.ownerId}".count`, attempt.id) as
          { releases: number; reserved: number | null } | undefined
        if (!control?.reserved) return
        const released = isReleased(attempt, control.releases)
        this.record(
          attempt.id,
          { pending: -1, [released ? 'responded' : outcome]: 1 },
          !released && attempt.releases !== undefined ? -1 : 0
        )
      })
      .immediate()
  }

  /**
   * Waits before an error response, never resuming the mutating route. A delay
   * ends after `delay_ms`, a hold when its control is released; the control's
   * lifetime bounds both.
   */
  async wait(fault: RestFault, signal: AbortSignal): Promise<void> {
    recoverRestFaultOutcomes(this.db)
    const hold = fault.mode === 'hold'
    const expiresAt = Date.parse(fault.expires_at ?? '')
    // Entering the wait and reading the release count in one transaction
    // decides whether a concurrent release includes this attempt. The lifetime
    // may have ended since the claim, also while waiting for the write lock.
    const reserved = this.isClosed
      ? undefined
      : this.db
          .transaction(() => {
            const row = this.db
              .prepare(
                `SELECT COALESCE(SUM(json_extract(outcomes, '$.pending')), 0) AS pending FROM test_rest_faults`
              )
              .get() as { pending: number }
            if (row.pending >= 256 || expiresAt <= Date.now()) return undefined
            this.record(
              fault.id,
              { pending: 1, ...(hold ? { held: 1 } : { delayed: 1 }) },
              hold ? 1 : 0
            )
            const control = this.db
              .prepare('SELECT releases FROM test_rest_faults WHERE id = ?')
              .get(fault.id) as { releases: number } | undefined
            return { releases: control?.releases ?? 0 }
          })
          .immediate()
    if (!reserved) {
      this.record(fault.id, { cancelled: 1 })
      return
    }
    await new Promise<void>((resolve) => {
      let finished = false
      const deadline = expiresAt - Date.now()
      const delay = hold ? Infinity : (fault.delay_ms ?? 0)
      const attempt: PendingAttempt = {
        id: fault.id,
        ...(hold && { releases: reserved.releases }),
        finish: (outcome) => {
          if (finished) return
          finished = true
          clearTimeout(attempt.timer)
          if (attempt.onAbort)
            signal.removeEventListener('abort', attempt.onAbort)
          this.pending.delete(attempt)
          if (this.pending.size === 0) {
            activeOwners.delete(this.ownerId)
            clearInterval(this.monitor)
            this.monitor = undefined
          }
          this.leave(attempt, outcome)
          resolve()
        },
      }
      attempt.onAbort = () => {
        attempt.finish('disconnected')
      }
      attempt.timer = setTimeout(
        () => {
          attempt.finish(deadline <= delay ? 'cancelled' : 'responded')
        },
        Math.max(0, Math.min(delay, deadline))
      )
      attempt.timer.unref()
      this.pending.add(attempt)
      activeOwners.set(this.ownerId, this)
      this.monitor ??= setInterval(() => {
        if (this.db.open) this.pruneOwn()
        else this.shutdown(false)
      }, 25)
      this.monitor.unref()
      signal.addEventListener('abort', attempt.onAbort, { once: true })
      if (this.isClosed) attempt.finish('cancelled')
      else if (signal.aborted) attempt.onAbort()
    })
  }

  /** Ends every live wait before server drain and prohibits new controls. */
  shutdown(disarm = true): void {
    this.isClosed = true
    if (disarm && this.db.open)
      this.db
        .prepare(
          `UPDATE test_rest_faults SET remaining = 0
          WHERE json_extract(options, '$.mode') IS NOT NULL`
        )
        .run()
    for (const attempt of this.pending) attempt.finish('cancelled')
  }
}

const runtimes = new WeakMap<Database, RestFaultRuntime>()

/** Returns the resource owner shared by middleware and all cleanup paths. */
export function getRestFaultRuntime(db: Database): RestFaultRuntime {
  let runtime = runtimes.get(db)
  if (!runtime) {
    runtime = new RestFaultRuntime(db)
    runtimes.set(db, runtime)
  }
  return runtime
}

/**
 * Removes controls whose ownership or scope changed and disarms expired ones.
 * Writes that depend on this repeat it under their lock: another connection can
 * commit, or a deadline pass, after the earlier pruning.
 */
function invalidateRestFaults(db: Database): void {
  db.prepare(
    `DELETE FROM test_rest_faults WHERE owner_token IS NOT NULL AND
    (owner_token != (SELECT bot_token FROM guilds WHERE id = guild_id)
      OR (channel_id IS NOT NULL AND guild_id !=
        (SELECT guild_id FROM channels WHERE id = channel_id)))`
  ).run()
  db.prepare(
    `UPDATE test_rest_faults SET remaining = 0
    WHERE expires_at > 0 AND expires_at <= ? AND remaining > 0`
  ).run(Date.now())
}

/** Expires unused attempts and cancels deleted or reassigned ownership. */
export function pruneRestFaults(db: Database): void {
  recoverRestFaultOutcomes(db)
  invalidateRestFaults(db)
  getRestFaultRuntime(db).prune()
}

/** Exposes canonical page queries without changing legacy response shapes. */
function deserializeFault(
  row: StoredRestFault | undefined
): RestFault | undefined {
  if (!row) return undefined
  const { query, options, outcomes, expires_at: expiresAt } = row
  const fault = {
    id: row.id,
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    method: row.method,
    path: row.path,
    status: row.status,
    code: row.code,
    message: row.message,
    times: row.times,
    remaining: row.remaining,
    consumed: row.consumed,
  }
  // Ownership credentials are never exposed by the control API.
  const configuration = JSON.parse(options) as Partial<RestFaultRequest>
  const evidence = {
    ...emptyOutcomes(),
    ...JSON.parse(outcomes),
  } as RestFaultOutcomes
  return {
    ...fault,
    ...configuration,
    ...(configuration.mode && {
      expires_at: new Date(expiresAt).toISOString(),
      outcomes: evidence,
      state:
        evidence.pending > 0
          ? configuration.mode === 'hold'
            ? 'holding'
            : 'delaying'
          : Date.now() >= expiresAt
            ? 'expired'
            : fault.remaining === 0
              ? 'exhausted'
              : 'armed',
    }),
    ...(query && { query: JSON.parse(query) as RestFaultRequest['query'] }),
  }
}

/** Selector fields that determine which guild and bot own a control. */
export type RestFaultSelector = Pick<
  RestFaultRequest,
  'method' | 'path' | 'guild_id'
>

/** Guild, owning bot and optional channel that scope one control. */
export interface RestFaultScope {
  guild: { id: string; bot_token: string }
  channelId: string | null
  /** Whether only the scope's owning bot may consume the control. */
  ownerBound: boolean
}

/**
 * Joins a stored interaction to its guild, the bot owning that guild and the
 * interaction's application, and its channel. The guild is the interaction's
 * own, or its channel's when only a channel was recorded; interactions outside
 * a guild, with a vanished channel, or whose application is not the guild's
 * bot have no scope.
 */
const INTERACTION_FAULT_SCOPE_SQL = `
  FROM interactions i
  LEFT JOIN channels c ON c.id = i.channel_id
  JOIN guilds g ON g.id = COALESCE(i.guild_id, c.guild_id)
  JOIN bots b ON b.token = g.bot_token AND b.user_id = i.application_id
  WHERE (i.channel_id IS NULL OR c.guild_id = g.id)`

/** Resolves an interaction selector's scope from the stored interaction. */
function resolveInteractionFaultScope(
  db: Database,
  interactionId: string
): RestFaultScope | undefined {
  const row = db
    .prepare(
      `SELECT g.id, g.bot_token, i.channel_id ${INTERACTION_FAULT_SCOPE_SQL} AND i.id = ?`
    )
    .get(interactionId) as
    { id: string; bot_token: string; channel_id: string | null } | undefined
  return row
    ? {
        guild: { id: row.id, bot_token: row.bot_token },
        channelId: row.channel_id,
        ownerBound: true,
      }
    : undefined
}

/** Resolves the scope an exact selector derives from existing fixtures. */
export function resolveRestFaultScope(
  db: Database,
  request: RestFaultSelector
): RestFaultScope | undefined {
  const interactionId = parseRestFaultInteractionSelector(
    request.method,
    request.path
  )
  if (interactionId !== undefined)
    return resolveInteractionFaultScope(db, interactionId)
  const applicationCommand = parseRestFaultApplicationCommandSelector(
    request.method,
    request.path
  )
  if (applicationCommand) {
    // The guild must exist and be owned by the bot that is the path's application.
    const guild = db
      .prepare(
        `SELECT g.id, g.bot_token FROM guilds g WHERE g.id = ?
        AND EXISTS (SELECT 1 FROM bots b WHERE b.token = g.bot_token
          AND b.user_id = ?)`
      )
      .get(applicationCommand.guildId, applicationCommand.applicationId) as
      { id: string; bot_token: string } | undefined
    return guild ? { guild, channelId: null, ownerBound: true } : undefined
  }
  const parts = request.path.split('/')
  const channelId = parts[1] === 'channels' ? parts[2] : null
  const channelEdit = isRestFaultChannelEdit(request.method, request.path)
  const guildLeave = isRestFaultGuildLeave(request.method, request.path)
  const guild = channelId
    ? (db
        .prepare(
          `SELECT g.id, g.bot_token FROM channels c
          JOIN guilds g ON g.id = c.guild_id WHERE c.id = ?
          AND (? = 0 OR (c.type NOT IN (1, 3, 10, 11, 12)
            AND EXISTS (SELECT 1 FROM bots b WHERE b.token = g.bot_token)))`
        )
        .get(channelId, Number(channelEdit)) as
        { id: string; bot_token: string } | undefined)
    : (db
        .prepare('SELECT id, bot_token FROM guilds WHERE id = ?')
        .get(
          parts[1] === 'users'
            ? guildLeave
              ? parts[4]
              : request.guild_id
            : parts[2]
        ) as { id: string; bot_token: string } | undefined)
  return guild?.id
    ? {
        guild,
        channelId,
        ownerBound:
          channelEdit ||
          guildLeave ||
          isRestFaultApplicationScoped(request.method, request.path),
      }
    : undefined
}

/** Resolves ownership and inserts a control inside the caller's transaction. */
function insertRestFault(
  db: Database,
  request: RestFaultRequest
): RestFault | 'UNKNOWN_SCOPE' | 'CONFLICT' {
  const query = request.query ? JSON.stringify(request.query) : ''
  const scope = resolveRestFaultScope(db, request)
  if (!scope) return 'UNKNOWN_SCOPE'
  const { guild, channelId } = scope
  if (
    db
      .prepare(
        `SELECT f.id FROM test_rest_faults f JOIN guilds g ON g.id = f.guild_id
         WHERE f.method = ? AND f.path = ? AND f.query = ? AND f.remaining > 0
         AND ((f.method != 'GET' AND f.path != '/users/@me/channels') OR g.bot_token = ?)
         AND (f.path != '/users/@me/channels'
           OR json_extract(f.options, '$.recipient_id') IS NULL
           OR ? IS NULL OR json_extract(f.options, '$.recipient_id') = ?)
         AND (json_extract(f.options, '$.message_id') IS NULL
           OR ? IS NULL OR json_extract(f.options, '$.message_id') = ?)`
      )
      .get(
        request.method,
        request.path,
        query,
        guild.bot_token,
        request.recipient_id ?? null,
        request.recipient_id ?? null,
        request.message_id ?? null,
        request.message_id ?? null
      )
  )
    return 'CONFLICT'
  const id = generateSnowflake()
  db.prepare(
    `INSERT INTO test_rest_faults
    (id, guild_id, channel_id, method, path, query, status, code, message, times, remaining, options, expires_at, owner_token)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    guild.id,
    channelId,
    request.method,
    request.path,
    query,
    request.status,
    request.code,
    request.message,
    request.times,
    request.times,
    JSON.stringify({
      ...(request.recipient_id !== undefined && {
        recipient_id: request.recipient_id,
      }),
      ...(request.message_id !== undefined && {
        message_id: request.message_id,
      }),
      ...(request.mode && {
        mode: request.mode,
        timeout_ms: request.timeout_ms,
        retry_after: request.retry_after,
        global: request.global,
        delay_ms: request.delay_ms,
      }),
    }),
    request.mode ? Date.now() + (request.timeout_ms ?? 30_000) : 0,
    scope.ownerBound || request.mode ? guild.bot_token : null
  )
  const result = deserializeFault(
    db
      .prepare('SELECT * FROM test_rest_faults WHERE id = ?')
      .get(id) as StoredRestFault
  )
  if (!result) throw new Error('Inserted REST fault is missing')
  return result
}

/** Arms an exact request with guild cleanup and selector-specific bot scope. */
export function createRestFault(
  db: Database,
  request: RestFaultRequest
): RestFault | 'UNKNOWN_SCOPE' | 'CONFLICT' {
  if (getRestFaultRuntime(db).isClosed) return 'CONFLICT'
  pruneRestFaults(db)
  // Serialize conflict checking and insertion across SQLite connections.
  return db
    .transaction(() => {
      invalidateRestFaults(db)
      return insertRestFault(db, request)
    })
    .immediate()
}

/** Retrieves one control's configuration and exact consumption counters. */
export function getRestFault(db: Database, id: string): RestFault | undefined {
  pruneRestFaults(db)
  return deserializeFault(
    db.prepare('SELECT * FROM test_rest_faults WHERE id = ?').get(id) as
      StoredRestFault | undefined
  )
}

/** A control together with the number of held attempts one release ended. */
export interface ReleasedRestFault extends RestFault {
  released: number
}

/**
 * Releases every attempt a `hold` control holds at this moment, without
 * disarming it. Waits of this process finish before this returns; those of
 * another process sharing the file finish on its bounded live-wait check. Any
 * other control, or one with no unreleased hold, releases zero attempts.
 */
export function releaseRestFault(
  db: Database,
  id: string
): ReleasedRestFault | undefined {
  pruneRestFaults(db)
  // Counting and marking in one transaction covers exactly the holds entered
  // before it that no earlier release counted, even if still being answered.
  const result = db
    .transaction(() => {
      // Reconciled under the write lock: never count an abandoned owner's holds
      // or release a control that has just been invalidated.
      recoverRestFaultOutcomes(db)
      invalidateRestFaults(db)
      const row = db
        .prepare('SELECT * FROM test_rest_faults WHERE id = ?')
        .get(id) as StoredRestFault | undefined
      const found = deserializeFault(row)
      if (!row || !found) return undefined
      const owners = JSON.parse(row.pending_owners) as Record<
        string,
        PendingOwner
      >
      let released = 0
      if (row.expires_at > Date.now())
        for (const owner of Object.values(owners)) {
          released += owner.unreleased ?? 0
          owner.unreleased = 0
        }
      if (released > 0)
        db.prepare(
          `UPDATE test_rest_faults SET releases = releases + 1,
          pending_owners = ? WHERE id = ?`
        ).run(JSON.stringify(owners), id)
      return { found, released }
    })
    .immediate()
  // Pruning during the read applies the release to this process's waits. A
  // control removed meanwhile is reported as the release found it.
  return (
    result && {
      ...(getRestFault(db, id) ?? result.found),
      released: result.released,
    }
  )
}

/** Cancels a control and removes its retained consumption history. */
export function deleteRestFault(db: Database, id: string): boolean {
  const deleted =
    db.prepare('DELETE FROM test_rest_faults WHERE id = ?').run(id).changes > 0
  getRestFaultRuntime(db).prune()
  return deleted
}

/**
 * Maps a native token-authorized interaction request to its token-free
 * selector path and owning bot. The ID and token (or application ID and
 * token) must identify the same stored interaction in a guild whose bot is
 * the interaction's application; anything else follows the native route
 * without consuming a control.
 */
export function resolveInteractionFaultTarget(
  db: Database,
  method: string,
  path: string
): { path: string; ownerToken: string } | undefined {
  const callback =
    method === 'POST'
      ? /^\/interactions\/([^/]+)\/([^/]+)\/callback$/.exec(path)
      : null
  const original = ['GET', 'PATCH', 'DELETE'].includes(method)
    ? /^\/webhooks\/([^/]+)\/([^/]+)\/messages\/@original$/.exec(path)
    : null
  const match = callback ?? original
  if (!match) return undefined
  const row = db
    .prepare(
      `SELECT i.id, g.bot_token ${INTERACTION_FAULT_SCOPE_SQL}
      AND ${callback ? 'i.id' : 'i.application_id'} = ? AND i.token = ?`
    )
    .get(match[1], match[2]) as { id: string; bot_token: string } | undefined
  return row
    ? {
        path: callback
          ? `/interactions/${row.id}/callback`
          : `/interactions/${row.id}/messages/@original`,
        ownerToken: row.bot_token,
      }
    : undefined
}

/** Request path in selector form and the bot that owns an interaction route. */
export interface RestFaultRequestTarget {
  /** Version-prefix-free selector path the request is matched as. */
  path: string
  /** Bot owning the stored interaction of a token-authorized request. */
  interactionOwner?: string
  /**
   * True for the token-free interaction pseudo-paths sent directly: only a
   * verified native interaction request may match those selectors.
   */
  forgedInteractionPath: boolean
}

/**
 * Derives the selector form of a request: strips the version prefix, decodes
 * the `@me` spellings selectors use, and resolves token-authorized interaction
 * routes to their token-free selector. Shared by fault and observation
 * matching so both see exactly the same path.
 * @param db - Database
 * @param method - HTTP method
 * @param rawPath - Request path as received
 * @param botUserId - User ID of the authenticated bot, if any
 */
export function resolveRestFaultRequestTarget(
  db: Database,
  method: string,
  rawPath: string,
  botUserId?: string
): RestFaultRequestTarget {
  let path = rawPath
    .replace(/^\/api(?:\/v10)?(?=\/)/, '')
    .replace(/^\/users\/%40me\/(?=channels$|guilds\/\d{1,20}$)/, '/users/@me/')
  const interaction = resolveInteractionFaultTarget(db, method, path)
  if (interaction) path = interaction.path
  // Token-free interaction selectors are never reachable by sending their
  // pseudo-paths directly; only a verified native request matches them.
  else if (parseRestFaultInteractionSelector(method, path))
    return { path, forgedInteractionPath: true }
  // The native voice-state read resolves `@me` (or `%40me`, which decodeURI
  // keeps) to the calling bot, so the selector for that bot's numeric user ID
  // matches either spelling.
  if (method === 'GET' && botUserId)
    path = path.replace(
      /^(\/guilds\/\d{1,20}\/voice-states)\/(?:@|%40)me$/,
      (_, prefix: string) => `${prefix}/${botUserId}`
    )
  return {
    path,
    interactionOwner: interaction?.ownerToken,
    forgedInteractionPath: false,
  }
}

/**
 * Reads the message IDs a bulk-delete request lists, from a copy of its raw
 * body so 19-digit Snowflakes keep their precision and the route can still read
 * it. Invalid entries are skipped; a body without a readable `messages` array
 * lists nothing. Shared by narrowed fault and observation matching, which call
 * it only when needed because it waits for the whole body.
 * @param request - Incoming bulk-delete request
 * @returns The listed IDs, or undefined when the body never fully arrived
 */
export async function readRestFaultMessageIds(
  request: Request
): Promise<string[] | undefined> {
  let body: string
  try {
    body = await request.clone().text()
  } catch {
    return undefined
  }
  const entries = readBulkDeleteEntries(body) ?? []
  return entries.filter((id) => isSnowflakeString(id))
}

/**
 * Whether an active control of this exact request that the caller could consume
 * is narrowed to a listed message, so that matching it needs the request body.
 * Expired and invalidated controls are pruned first and never delay a request,
 * nor do controls bound to another bot.
 * @param db - Database
 * @param method - HTTP method
 * @param path - Selector-form path, see `resolveRestFaultRequestTarget`
 * @param botToken - Token of a Bot caller
 */
export function hasMessageNarrowedRestFault(
  db: Database,
  method: string,
  path: string,
  botToken?: string
): boolean {
  if (!isRestFaultBulkDelete(method, path)) return false
  pruneRestFaults(db)
  return (
    db
      .prepare(
        `SELECT 1 FROM test_rest_faults WHERE method = ? AND path = ?
        AND remaining > 0
        AND json_extract(options, '$.message_id') IS NOT NULL
        AND (owner_token IS NULL OR owner_token = ?)`
      )
      .get(method, path, botToken ?? null) !== undefined
  )
}

/**
 * Atomically consumes one matching attempt, with no ordinary route side
 * effects. `clientId` is the OAuth2 client of a Bearer-authenticated caller;
 * it only matters for application-scoped selectors, whose owning bot is the
 * application with that ID. `messageIds` are the IDs a bulk-delete request
 * lists; of several matching narrowed controls the earliest armed is consumed.
 */
export function consumeRestFault(
  db: Database,
  method: string,
  path: string,
  botToken?: string,
  search = new URLSearchParams(),
  recipientId?: string,
  clientId?: string,
  messageIds: string[] = []
): RestFault | undefined {
  pruneRestFaults(db)
  const applicationScoped = isRestFaultApplicationScoped(method, path)
  let query = ''
  if (method === 'GET' && isRestFaultPagePath(path)) {
    const values: Record<string, string> = {}
    for (const key of ['limit', 'after', 'before', 'around']) {
      const entries = search.getAll(key)
      if (entries.length > 1) return undefined
      const first = entries.at(0)
      if (first !== undefined) values[key] = first
    }
    const normalized = normalizeRestFaultQuery(path, values)
    if (!normalized) return undefined
    query = JSON.stringify(normalized)
  }
  // SQLite's single statement is atomic, including concurrent HTTP attempts.
  const claim = db.prepare(
    `UPDATE test_rest_faults
    SET remaining = remaining - 1, consumed = consumed + 1
    WHERE id = (
      SELECT f.id FROM test_rest_faults f JOIN guilds g ON g.id = f.guild_id
      WHERE f.method = ? AND f.path = ? AND f.query = ? AND f.remaining > 0
      AND (? = 1 OR (f.method != 'GET' AND f.path != '/users/@me/channels' AND ? = 0) OR g.bot_token = ?)
      AND (f.path != '/users/@me/channels'
        OR json_extract(f.options, '$.recipient_id') IS NULL
        OR json_extract(f.options, '$.recipient_id') = ?)
      AND (json_extract(f.options, '$.message_id') IS NULL
        OR json_extract(f.options, '$.message_id') IN
          (SELECT value FROM json_each(?)))
      AND (f.owner_token IS NULL OR f.owner_token = ?
        OR (? = 1 AND f.owner_token IN
          (SELECT token FROM bots WHERE user_id = ?)))
      AND (? = 0 OR f.path NOT LIKE '/applications/%'
        OR EXISTS (SELECT 1 FROM bots b WHERE b.token = f.owner_token
          AND f.path LIKE '/applications/' || b.user_id || '/%'))
      ORDER BY f.rowid
      LIMIT 1
    )
    RETURNING *`
  )
  const claimed = db
    .transaction(() => {
      invalidateRestFaults(db)
      return claim.get(
        method,
        path,
        query,
        Number(applicationScoped),
        method === 'POST' && isRestFaultGuildChannelCreatePath(path) ? 1 : 0,
        botToken ?? null,
        recipientId ?? null,
        JSON.stringify(messageIds),
        botToken ?? null,
        Number(applicationScoped && clientId !== undefined),
        clientId ?? null,
        Number(applicationScoped)
      ) as StoredRestFault | undefined
    })
    .immediate()
  return deserializeFault(claimed)
}

/** Clears controls and history globally or only in a bot's current guilds. */
export function resetRestFaults(db: Database, token?: string): void {
  if (token) {
    db.prepare(
      `DELETE FROM test_rest_faults WHERE guild_id IN
      (SELECT id FROM guilds WHERE bot_token = ?)`
    ).run(token)
  } else {
    db.exec('DELETE FROM test_rest_faults')
  }
  getRestFaultRuntime(db).prune()
}
