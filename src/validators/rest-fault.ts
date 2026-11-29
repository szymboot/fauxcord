import { isSnowflakeString } from './bulk-delete'

/** Exact request selector and Discord-shaped failure configured by tests. */
export interface RestFaultRequest {
  method: 'DELETE' | 'PUT' | 'PATCH' | 'POST' | 'GET'
  path: string
  /** Cleanup scope and owning bot selector; required for global user routes. */
  guild_id?: string
  /** Optional exact body selector, supported only for DM channel creation. */
  recipient_id?: string
  /** Optional listed-message selector, supported only for bulk deletion. */
  message_id?: string
  /** Exact normalized page selector, supported only on the three list GETs. */
  query?: RestFaultQuery
  status: number
  code: number
  message: string
  times: number
  /** Explicit bounded failure mode; omitted for legacy HTTP errors. */
  mode?: 'rate_limit' | 'delay' | 'disconnect' | 'hold'
  retry_after?: number
  global?: boolean
  delay_ms?: number
  timeout_ms?: number
}

/** Canonical page size and optional single numeric cursor. */
export interface RestFaultQuery {
  limit: number
  after?: string
  before?: string
  around?: string
}

/** Identifies the owner-scoped selector for an existing guild channel edit. */
export function isRestFaultChannelEdit(method: unknown, path: string): boolean {
  return method === 'PATCH' && /^\/channels\/\d{1,20}$/.test(path)
}

/** Identifies exact guild scopes that can be armed before a channel exists. */
export function isRestFaultGuildChannelCreatePath(path: string): boolean {
  return /^\/guilds\/\d{1,20}\/channels$/.test(path)
}

/**
 * Extracts the interaction ID from the token-free interaction selectors:
 * `POST /interactions/{id}/callback` and `GET|PATCH|DELETE
 * /interactions/{id}/messages/@original`. The secret interaction token is
 * deliberately not part of a selector; the middleware matches it against the
 * stored interaction at request time.
 */
export function parseRestFaultInteractionSelector(
  method: unknown,
  path: string
): string | undefined {
  const match =
    method === 'POST'
      ? /^\/interactions\/(\d{1,20})\/callback$/.exec(path)
      : typeof method === 'string' &&
          ['GET', 'PATCH', 'DELETE'].includes(method)
        ? /^\/interactions\/(\d{1,20})\/messages\/@original$/.exec(path)
        : null
  return match?.[1]
}

/**
 * Extracts the application and guild IDs from the guild-scoped application
 * command selectors:
 * `GET|PUT /applications/{app}/guilds/{guild}/commands`,
 * `GET /applications/{app}/guilds/{guild}/commands/permissions`, and
 * `GET|PUT /applications/{app}/guilds/{guild}/commands/{command}/permissions`.
 */
export function parseRestFaultApplicationCommandSelector(
  method: unknown,
  path: string
): { applicationId: string; guildId: string } | undefined {
  const match =
    method === 'GET'
      ? /^\/applications\/(\d{1,20})\/guilds\/(\d{1,20})\/commands(?:\/permissions|\/\d{1,20}\/permissions)?$/.exec(
          path
        )
      : method === 'PUT'
        ? /^\/applications\/(\d{1,20})\/guilds\/(\d{1,20})\/commands(?:\/\d{1,20}\/permissions)?$/.exec(
            path
          )
        : null
  return match ? { applicationId: match[1], guildId: match[2] } : undefined
}

/** Identifies the exact guild role listing selector (`GET /guilds/{id}/roles`). */
export function isRestFaultGuildRolesRead(
  method: unknown,
  path: string
): boolean {
  return method === 'GET' && /^\/guilds\/\d{1,20}\/roles$/.test(path)
}

/**
 * Identifies selectors that belong to the guild's owning application: a
 * request authenticated with the owning bot's token or with an OAuth2 Bearer
 * token issued to that application consumes them.
 */
export function isRestFaultApplicationScoped(
  method: unknown,
  path: string
): boolean {
  return (
    parseRestFaultApplicationCommandSelector(method, path) !== undefined ||
    isRestFaultGuildRolesRead(method, path)
  )
}

/** Identifies the exact selector for the calling bot leaving a guild. */
export function isRestFaultGuildLeave(method: unknown, path: string): boolean {
  return method === 'DELETE' && /^\/users\/@me\/guilds\/\d{1,20}$/.test(path)
}

/** Identifies the exact single message read selector (`GET /channels/{id}/messages/{id}`). */
export function isRestFaultMessageRead(method: unknown, path: string): boolean {
  return (
    method === 'GET' && /^\/channels\/\d{1,20}\/messages\/\d{1,20}$/.test(path)
  )
}

/** Identifies the exact bulk deletion selector of one channel. */
export function isRestFaultBulkDelete(method: unknown, path: string): boolean {
  return (
    method === 'POST' &&
    /^\/channels\/\d{1,20}\/messages\/bulk-delete$/.test(path)
  )
}

/** Identifies list routes whose faults select a page rather than ignoring queries. */
export function isRestFaultPagePath(path: string): boolean {
  return (
    /^\/guilds\/\d{1,20}\/(?:members|bans)$/.test(path) ||
    /^\/channels\/\d{1,20}\/messages$/.test(path)
  )
}

/** Validates and canonicalizes a page query without losing snowflake precision. */
export function normalizeRestFaultQuery(
  path: string,
  value: unknown
): RestFaultQuery | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return undefined
  const query = value as Record<string, unknown>
  const members = path.endsWith('/members')
  const messages = path.startsWith('/channels/')
  const cursors = members
    ? ['after']
    : messages
      ? ['after', 'before', 'around']
      : ['after', 'before']
  if (
    Object.keys(query).some((key) => key !== 'limit' && !cursors.includes(key))
  )
    return undefined
  const rawLimit =
    query.limit === undefined
      ? members
        ? 1
        : messages
          ? 50
          : 1000
      : query.limit
  if (
    typeof rawLimit !== 'number' &&
    (typeof rawLimit !== 'string' || !/^\d{1,4}$/.test(rawLimit))
  )
    return undefined
  const limit = Number(rawLimit)
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > (messages ? 100 : 1000)
  )
    return undefined
  const result: RestFaultQuery = { limit }
  let cursorCount = 0
  for (const key of cursors) {
    if (query[key] === undefined) continue
    const raw = query[key]
    if (typeof raw !== 'string' || !/^\d{1,20}$/.test(raw)) return undefined
    result[key as 'after' | 'before' | 'around'] = BigInt(raw).toString()
    cursorCount++
  }
  if (cursorCount > 1) return undefined
  if (members && result.after === undefined) result.after = '0'
  return result
}

/** Selector facts the validated request fields are derived from. */
export interface RestFaultSelectorShape {
  userRead: boolean
  dmCreate: boolean
  /** Validated body selector; only present for DM channel creation. */
  recipientId: string | undefined
  /** Validated body selector; only present for bulk deletion. */
  messageId: string | undefined
  query: RestFaultQuery | undefined
}

/**
 * Validates the exact request selector (`method`, `path`, `guild_id`,
 * `message_id`, and the fault-only `recipient_id` and `query`) shared by REST
 * faults and observations. Returns undefined for an unsupported or
 * inconsistent selector.
 */
export function validateRestFaultSelector(
  body: Record<string, unknown>
): RestFaultSelectorShape | undefined {
  if (typeof body.path !== 'string') return undefined
  const userRead =
    body.method === 'GET' && /^\/users\/\d{1,20}$/.test(body.path)
  const dmCreate = body.method === 'POST' && body.path === '/users/@me/channels'
  const channelEdit = isRestFaultChannelEdit(body.method, body.path)
  const inviteCreate =
    body.method === 'POST' && /^\/channels\/\d{1,20}\/invites$/.test(body.path)
  const interactionSelector =
    parseRestFaultInteractionSelector(body.method, body.path) !== undefined
  const guildLeave = isRestFaultGuildLeave(body.method, body.path)
  const bulkDelete = isRestFaultBulkDelete(body.method, body.path)
  if (
    (channelEdit || inviteCreate || interactionSelector || bulkDelete) &&
    body.guild_id !== undefined
  )
    return undefined
  if (
    body.message_id !== undefined &&
    (!bulkDelete || !isSnowflakeString(body.message_id))
  )
    return undefined
  if (
    guildLeave &&
    body.guild_id !== undefined &&
    body.guild_id !== body.path.slice('/users/@me/guilds/'.length)
  )
    return undefined
  const guildChannelCreate =
    body.method === 'POST' && isRestFaultGuildChannelCreatePath(body.path)
  if (
    body.recipient_id !== undefined &&
    (!dmCreate ||
      typeof body.recipient_id !== 'string' ||
      !/^\d{1,20}$/.test(body.recipient_id))
  )
    return undefined
  const guildRead =
    body.method === 'GET' &&
    (/^\/guilds\/\d{1,20}\/(?:audit-logs|members|bans|invites|channels|(?:members|voice-states)\/\d{1,20})$/.test(
      body.path
    ) ||
      isRestFaultGuildRolesRead(body.method, body.path))
  const applicationCommand = parseRestFaultApplicationCommandSelector(
    body.method,
    body.path
  )
  const pageRead = body.method === 'GET' && isRestFaultPagePath(body.path)
  const messageRead = isRestFaultMessageRead(body.method, body.path)
  const query = pageRead
    ? normalizeRestFaultQuery(
        body.path,
        body.query === undefined ? {} : body.query
      )
    : undefined
  if (
    (pageRead && !query) ||
    (!pageRead && body.query !== undefined) ||
    (pageRead && !guildRead && body.guild_id !== undefined) ||
    // The single message read derives its Guild from the Channel, like the list.
    (messageRead && body.guild_id !== undefined)
  )
    return undefined
  if (
    ((userRead || dmCreate) && body.guild_id === undefined) ||
    ((dmCreate ||
      guildChannelCreate ||
      applicationCommand ||
      body.method === 'GET') &&
      body.guild_id !== undefined &&
      (typeof body.guild_id !== 'string' ||
        !/^\d{1,20}$/.test(body.guild_id) ||
        ((guildRead || guildChannelCreate) &&
          body.guild_id !== body.path.split('/', 3)[2]) ||
        (applicationCommand && body.guild_id !== applicationCommand.guildId)))
  )
    return undefined

  const supported =
    userRead ||
    dmCreate ||
    channelEdit ||
    inviteCreate ||
    guildChannelCreate ||
    guildRead ||
    pageRead ||
    messageRead ||
    applicationCommand !== undefined ||
    guildLeave ||
    interactionSelector ||
    bulkDelete ||
    (body.method === 'POST' &&
      /^\/channels\/\d{1,20}\/messages$/.test(body.path)) ||
    (body.method === 'DELETE' &&
      /^\/(?:channels\/\d{1,20}(?:\/messages\/\d{1,20})?|guilds\/\d{1,20}\/(?:bans\/\d{1,20}|members\/\d{1,20}\/roles\/\d{1,20}))$/.test(
        body.path
      )) ||
    (body.method === 'PATCH' &&
      /^\/channels\/\d{1,20}\/messages\/\d{1,20}$/.test(body.path)) ||
    (body.method === 'PUT' &&
      /^\/guilds\/\d{1,20}\/(?:bans\/\d{1,20}|members\/\d{1,20}\/roles\/\d{1,20})$/.test(
        body.path
      )) ||
    (body.method === 'PATCH' &&
      /^\/guilds\/\d{1,20}\/members\/\d{1,20}$/.test(body.path))
  return supported
    ? {
        userRead,
        dmCreate,
        recipientId:
          typeof body.recipient_id === 'string' ? body.recipient_id : undefined,
        messageId:
          typeof body.message_id === 'string' ? body.message_id : undefined,
        query,
      }
    : undefined
}

/** Returns a validated, bounded fault request, or undefined for invalid input. */
export function validateRestFault(
  value: unknown
): RestFaultRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const body = value as Record<string, unknown>
  if (typeof body.path !== 'string') return undefined
  const mode = body.mode
  if (
    mode !== undefined &&
    (typeof mode !== 'string' ||
      !['rate_limit', 'delay', 'disconnect', 'hold'].includes(mode))
  )
    return undefined
  const timeout = body.timeout_ms === undefined ? 30_000 : body.timeout_ms
  if (
    mode !== undefined &&
    (typeof timeout !== 'number' ||
      !Number.isSafeInteger(timeout) ||
      timeout < 1 ||
      timeout > 60_000)
  )
    return undefined
  if (mode === undefined && body.timeout_ms !== undefined) return undefined
  if (mode === 'rate_limit') {
    if (
      typeof body.retry_after !== 'number' ||
      !Number.isFinite(body.retry_after) ||
      body.retry_after <= 0 ||
      body.retry_after > 60 ||
      (body.global !== undefined && typeof body.global !== 'boolean') ||
      (body.status !== undefined && body.status !== 429)
    )
      return undefined
  } else if (body.retry_after !== undefined || body.global !== undefined)
    return undefined
  if (mode === 'delay') {
    if (
      typeof body.delay_ms !== 'number' ||
      !Number.isSafeInteger(body.delay_ms) ||
      body.delay_ms < 1 ||
      body.delay_ms > 60_000
    )
      return undefined
  } else if (body.delay_ms !== undefined) return undefined
  const status =
    body.status === undefined
      ? mode === 'rate_limit'
        ? 429
        : mode
          ? 504
          : undefined
      : body.status
  const code = body.code === undefined ? (mode ? 0 : undefined) : body.code
  const message =
    body.message === undefined
      ? mode === 'rate_limit'
        ? 'You are being rate limited.'
        : mode
          ? 'Transport failure'
          : undefined
      : body.message
  const times = body.times === undefined ? 1 : body.times
  if (
    typeof times !== 'number' ||
    times < 1 ||
    times > 100 ||
    !Number.isSafeInteger(times)
  )
    return undefined
  if (
    typeof status !== 'number' ||
    status < 400 ||
    status > 599 ||
    !Number.isSafeInteger(status)
  )
    return undefined
  if (typeof code !== 'number' || code < 0 || !Number.isSafeInteger(code))
    return undefined
  if (
    typeof message !== 'string' ||
    message.length === 0 ||
    message.length > 1000
  )
    return undefined

  const selector = validateRestFaultSelector(body)
  if (!selector) return undefined
  const { userRead, dmCreate, recipientId, messageId, query } = selector
  return {
    method: body.method as RestFaultRequest['method'],
    path: body.path,
    ...((userRead || dmCreate) && { guild_id: body.guild_id as string }),
    ...(dmCreate && recipientId !== undefined && { recipient_id: recipientId }),
    ...(messageId !== undefined && { message_id: messageId }),
    ...(query && { query }),
    status,
    code,
    message,
    times,
    ...(mode !== undefined && {
      mode: mode as RestFaultRequest['mode'],
      timeout_ms: typeof timeout === 'number' ? timeout : 30_000,
      ...(mode === 'rate_limit' && {
        retry_after:
          typeof body.retry_after === 'number' ? body.retry_after : undefined,
        global: typeof body.global === 'boolean' ? body.global : false,
      }),
      ...(mode === 'delay' && {
        delay_ms: typeof body.delay_ms === 'number' ? body.delay_ms : undefined,
      }),
    }),
  }
}
