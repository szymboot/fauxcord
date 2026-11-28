import { describe, expect, it, vi } from 'vitest'
import BetterSqlite3 from 'better-sqlite3'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { threadId, Worker } from 'node:worker_threads'
import { initializeDatabase, closeDatabase, type Database } from '../db'
import { seedBot, seedGuild, seedChannel } from '../test-helpers'
import {
  createRestFault,
  consumeRestFault,
  getRestFault,
  getRestFaultRuntime,
  deleteRestFault,
  releaseRestFault,
  type RestFault,
} from './rest-faults'

/** Arms a two-attempt message-send hold and selects its first attempt. */
function armHold(db: Database): { fault: RestFault; consumed: RestFault } {
  const token = 'Bot held'
  seedBot(db, token)
  const channel = seedChannel(db, seedGuild(db, token))
  const selector = `/channels/${channel}/messages`
  const fault = createRestFault(db, {
    method: 'POST',
    path: selector,
    mode: 'hold',
    timeout_ms: 60_000,
    times: 2,
    status: 504,
    code: 0,
    message: 'Held',
  })
  if (typeof fault === 'string') throw new Error(fault)
  const consumed = consumeRestFault(db, 'POST', selector, token)
  if (!consumed) throw new Error('Fault was not consumed')
  return { fault, consumed }
}

/** Keeps a control alive for the first clock read and expired afterwards. */
function passDeadlineAfterPruning(fault: RestFault) {
  const deadline = Date.parse(fault.expires_at ?? '')
  return vi
    .spyOn(Date, 'now')
    .mockReturnValue(deadline)
    .mockReturnValueOnce(deadline - 1)
}

/** Persists the evidence of one owner's live holds without a local wait. */
function persistOwner(
  db: Database,
  id: string,
  owner: {
    pid: number
    thread?: number
    count: number
    unreleased: number
  }
): void {
  db.prepare(
    'UPDATE test_rest_faults SET outcomes = ?, pending_owners = ? WHERE id = ?'
  ).run(
    JSON.stringify({ pending: owner.count, held: owner.count }),
    JSON.stringify({ [`owner-${owner.pid}`]: owner }),
    id
  )
}

/** Persists a release the way another process would, without pruning waits. */
function commitForeignRelease(db: Database, id: string): void {
  db.prepare(
    'UPDATE test_rest_faults SET releases = releases + 1 WHERE id = ?'
  ).run(id)
}

describe('REST fault selector index migration', () => {
  it('preserves mode-omitted channel-edit faults across shutdown and restart', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rest-edit-restart-'))
    const dbPath = path.join(directory, 'faults.db')
    let db = initializeDatabase(dbPath)
    try {
      const token = 'Bot edit-restart'
      seedBot(db, token)
      const guild = seedGuild(db, token)
      const channel = seedChannel(db, guild)
      const configuration = {
        times: 2,
        status: 503,
        code: 0,
        message: 'Unavailable',
      }
      const legacy = [
        createRestFault(db, {
          ...configuration,
          method: 'PATCH',
          path: `/channels/${channel}`,
        }),
        createRestFault(db, {
          ...configuration,
          method: 'POST',
          path: `/channels/${channel}/messages`,
        }),
        createRestFault(db, {
          ...configuration,
          method: 'DELETE',
          path: `/channels/${channel}`,
        }),
        createRestFault(db, {
          ...configuration,
          method: 'PATCH',
          path: `/channels/${channel}/messages/1513052391153471489`,
        }),
        createRestFault(db, {
          ...configuration,
          method: 'POST',
          path: `/guilds/${guild}/channels`,
        }),
      ]
      const explicit = (['rate_limit', 'delay', 'disconnect'] as const).map(
        (mode, index) => {
          const target = seedChannel(
            db,
            guild,
            String(333_333_333_333_333_334n + BigInt(index))
          )
          return createRestFault(db, {
            ...configuration,
            method: 'PATCH',
            path: `/channels/${target}`,
            mode,
            timeout_ms: 60_000,
            status: mode === 'rate_limit' ? 429 : 503,
            ...(mode === 'rate_limit' && { retry_after: 0.01 }),
            ...(mode === 'delay' && { delay_ms: 1000 }),
          })
        }
      )
      getRestFaultRuntime(db).shutdown()
      for (const fault of legacy) {
        if (typeof fault === 'string') throw new Error(fault)
        expect(getRestFault(db, fault.id)).toMatchObject({
          remaining: 2,
          consumed: 0,
        })
      }
      for (const fault of explicit) {
        if (typeof fault === 'string') throw new Error(fault)
        expect(getRestFault(db, fault.id)).toMatchObject({
          remaining: 0,
          consumed: 0,
        })
      }
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      for (const fault of legacy) {
        if (typeof fault === 'string') throw new Error(fault)
        expect(
          consumeRestFault(db, fault.method, fault.path, token)
        ).toMatchObject({
          id: fault.id,
          remaining: 1,
          consumed: 1,
        })
      }
      for (const fault of explicit) {
        if (typeof fault === 'string') throw new Error(fault)
        expect(
          consumeRestFault(db, fault.method, fault.path, token)
        ).toBeUndefined()
      }
    } finally {
      closeDatabase(db)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('preserves a live delayed request when another connection opens the same database', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rest-live-connection-'))
    const dbPath = path.join(directory, 'faults.db')
    const first = initializeDatabase(dbPath)
    let second: ReturnType<typeof initializeDatabase> | undefined
    try {
      const token = 'Bot same-file'
      seedBot(first, token)
      const guild = seedGuild(first, token)
      const channel = seedChannel(first, guild)
      const selector = `/channels/${channel}/messages`
      const fault = createRestFault(first, {
        method: 'POST',
        path: selector,
        mode: 'delay',
        delay_ms: 60_000,
        timeout_ms: 60_000,
        times: 2,
        status: 504,
        code: 0,
        message: 'Delayed',
      })
      if (typeof fault === 'string') throw new Error(fault)
      const consumed = consumeRestFault(first, 'POST', selector, token)
      if (!consumed) throw new Error('Fault was not consumed')
      const controller = new AbortController()
      const pending = getRestFaultRuntime(first).wait(
        consumed,
        controller.signal
      )
      second = initializeDatabase(dbPath)
      expect(getRestFault(second, fault.id)).toMatchObject({
        consumed: 1,
        state: 'delaying',
        outcomes: { pending: 1, cancelled: 0 },
      })
      closeDatabase(second)
      second = undefined
      expect(getRestFault(first, fault.id)).toMatchObject({
        remaining: 1,
        outcomes: { pending: 1 },
      })
      controller.abort()
      await pending
      expect(getRestFault(first, fault.id)).toMatchObject({
        outcomes: { pending: 0, cancelled: 0, responded: 0, disconnected: 1 },
      })
      const retry = consumeRestFault(first, 'POST', selector, token)
      if (!retry) throw new Error('Remaining attempt was unexpectedly disarmed')
      const retryPending = getRestFaultRuntime(first).wait(
        retry,
        new AbortController().signal
      )
      second = initializeDatabase(dbPath)
      expect(deleteRestFault(second, fault.id)).toBe(true)
      await retryPending
      expect(getRestFault(first, fault.id)).toBeUndefined()
    } finally {
      if (second?.open) closeDatabase(second)
      closeDatabase(first)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('retains bounded configuration and recovers interrupted delays after reopening', () => {
    const directory = mkdtempSync(
      path.join(tmpdir(), 'rest-transport-recovery-')
    )
    const dbPath = path.join(directory, 'faults.db')
    let db = initializeDatabase(dbPath)
    try {
      const token = 'Bot recovered'
      seedBot(db, token)
      const guild = seedGuild(db, token)
      const channel = seedChannel(db, guild)
      const selector = `/channels/${channel}/messages`
      const fault = createRestFault(db, {
        method: 'POST',
        path: selector,
        mode: 'delay',
        delay_ms: 1000,
        timeout_ms: 60_000,
        times: 2,
        status: 504,
        code: 0,
        message: 'Delayed',
      })
      if (typeof fault === 'string') throw new Error(fault)
      consumeRestFault(db, 'POST', selector, token)
      // Persist the evidence left by an interrupted process without a live timer.
      getRestFaultRuntime(db).record(fault.id, { pending: 1, delayed: 1 })
      db.close()
      db = initializeDatabase(dbPath)
      expect(getRestFault(db, fault.id)).toMatchObject({
        expires_at: fault.expires_at,
        mode: 'delay',
        remaining: 1,
        consumed: 1,
        state: 'armed',
        outcomes: { pending: 0, delayed: 1, cancelled: 1 },
      })
      expect(consumeRestFault(db, 'POST', selector, token)).toMatchObject({
        remaining: 0,
        consumed: 2,
        mode: 'delay',
        delay_ms: 1000,
      })
      db.close()
      db = initializeDatabase(dbPath)
      expect(getRestFault(db, fault.id)).toMatchObject({
        outcomes: { cancelled: 1 },
      })
    } finally {
      db.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('recovers an abandoned owner’s released holds as responded and the rest as cancelled', () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault } = armHold(db)
      const { pid } = spawnSync(process.execPath, ['-e', ''])
      // Two of the exited owner's three holds were counted by a release.
      persistOwner(db, fault.id, { pid, count: 3, unreleased: 1 })
      expect(getRestFault(db, fault.id)).toMatchObject({
        outcomes: { pending: 0, held: 3, responded: 2, cancelled: 1 },
      })
    } finally {
      db.close()
    }
  })

  it('never releases holds of an owner that exits while the release runs', () => {
    const db = initializeDatabase(':memory:')
    const kill = vi.spyOn(process, 'kill')
    try {
      const { fault } = armHold(db)
      persistOwner(db, fault.id, {
        pid: process.pid + 1,
        count: 1,
        unreleased: 1,
      })
      // Alive for the check before the release's transaction, gone inside it.
      kill
        .mockImplementationOnce(() => true)
        .mockImplementation(() => {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' })
        })
      expect(releaseRestFault(db, fault.id)).toMatchObject({
        released: 0,
        outcomes: { pending: 0, responded: 0, cancelled: 1 },
      })
    } finally {
      kill.mockRestore()
      db.close()
    }
  })

  it('releases a hold waiting in another worker thread of this process', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rest-hold-thread-'))
    const dbPath = path.join(directory, 'faults.db')
    const db = initializeDatabase(dbPath)
    let worker: Worker | undefined
    try {
      const { fault } = armHold(db)
      /** Resolves worktree-local modules for the worker fixture. */
      const moduleUrl = (file: string) =>
        JSON.stringify(pathToFileURL(path.resolve('src', file)).href)
      const script = path.join(directory, 'hold-worker.mjs')
      writeFileSync(
        script,
        `
        import { parentPort, workerData } from 'node:worker_threads'
        import { initializeDatabase, closeDatabase } from ${moduleUrl('db.ts')}
        import { consumeRestFault, getRestFaultRuntime } from ${moduleUrl('services/rest-faults.ts')}
        const db = initializeDatabase(workerData.dbPath)
        const fault = consumeRestFault(db, 'POST', workerData.path, 'Bot held')
        // Waits are unreferenced; the port keeps this thread alive meanwhile.
        parentPort.on('message', () => {})
        const pending = getRestFaultRuntime(db).wait(fault, new AbortController().signal)
        parentPort.postMessage('held')
        await pending
        closeDatabase(db)
        parentPort.postMessage('answered')
      `
      )
      worker = new Worker(script, {
        execArgv: ['--import', 'tsx'],
        workerData: { dbPath, path: fault.path },
      })
      const messages: unknown[] = []
      const errors: unknown[] = []
      worker.on('message', (value) => {
        messages.push(value)
      })
      worker.on('error', (error) => {
        errors.push(error)
      })
      /** Waits for the worker's next lifecycle message, surfacing its errors. */
      const reached = (expected: string[]) =>
        expect
          .poll(() => ({ messages, errors }), { timeout: 5000 })
          .toEqual({ messages: expected, errors: [] })
      await reached(['held'])
      expect(getRestFault(db, fault.id)).toMatchObject({
        state: 'holding',
        outcomes: { pending: 1, cancelled: 0 },
      })
      expect(releaseRestFault(db, fault.id)).toMatchObject({ released: 1 })
      await reached(['held', 'answered'])
      expect(getRestFault(db, fault.id)).toMatchObject({
        outcomes: { pending: 0, held: 1, responded: 1, cancelled: 0 },
      })
    } finally {
      await worker?.terminate()
      closeDatabase(db)
      rmSync(directory, { recursive: true, force: true })
    }
  }, 15_000)

  it('recovers another thread’s abandoned wait only after the control lifetime', () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault } = armHold(db)
      persistOwner(db, fault.id, {
        pid: process.pid,
        thread: threadId + 1,
        count: 1,
        unreleased: 1,
      })
      expect(getRestFault(db, fault.id)).toMatchObject({
        outcomes: { pending: 1, cancelled: 0 },
      })
      db.prepare('UPDATE test_rest_faults SET expires_at = ? WHERE id = ?').run(
        Date.now() - 6000,
        fault.id
      )
      expect(getRestFault(db, fault.id)).toMatchObject({
        state: 'expired',
        outcomes: { pending: 0, cancelled: 1, responded: 0 },
      })
    } finally {
      db.close()
    }
  })

  it('does not count an attempt again after recovery removed its reservation', async () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault, consumed } = armHold(db)
      const controller = new AbortController()
      const pending = getRestFaultRuntime(db).wait(consumed, controller.signal)
      db.prepare(
        `UPDATE test_rest_faults SET pending_owners = '{}', outcomes = ?
        WHERE id = ?`
      ).run(JSON.stringify({ held: 1, cancelled: 1 }), fault.id)
      controller.abort()
      await pending
      expect(getRestFault(db, fault.id)).toMatchObject({
        outcomes: { pending: 0, cancelled: 1, disconnected: 0, responded: 0 },
      })
    } finally {
      db.close()
    }
  })

  it('answers a release whose control is removed before it can be read again', async () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault, consumed } = armHold(db)
      const pending = getRestFaultRuntime(db).wait(
        consumed,
        new AbortController().signal
      )
      // Stands in for another connection deleting right after the commit.
      db.exec(
        `CREATE TEMP TRIGGER remove_released AFTER UPDATE OF releases
        ON test_rest_faults BEGIN
          DELETE FROM test_rest_faults WHERE id = NEW.id;
        END`
      )
      expect(releaseRestFault(db, fault.id)).toMatchObject({
        id: fault.id,
        mode: 'hold',
        released: 1,
      })
      await pending
      expect(getRestFault(db, fault.id)).toBeUndefined()
      expect(releaseRestFault(db, fault.id)).toBeUndefined()
    } finally {
      closeDatabase(db)
    }
  })

  it('never consumes a control whose deadline passes after pruning', () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault } = armHold(db)
      const now = passDeadlineAfterPruning(fault)
      try {
        expect(
          consumeRestFault(db, 'POST', fault.path, 'Bot held')
        ).toBeUndefined()
      } finally {
        now.mockRestore()
      }
      expect(getRestFault(db, fault.id)).toMatchObject({
        consumed: 1,
        remaining: 0,
      })
    } finally {
      db.close()
    }
  })

  it('never enters a wait whose lifetime ended after the claim', async () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault, consumed } = armHold(db)
      const now = vi
        .spyOn(Date, 'now')
        .mockReturnValue(Date.parse(fault.expires_at ?? ''))
      try {
        await getRestFaultRuntime(db).wait(
          consumed,
          new AbortController().signal
        )
        expect(getRestFault(db, fault.id)).toMatchObject({
          consumed: 1,
          outcomes: { pending: 0, held: 0, cancelled: 1, responded: 0 },
        })
      } finally {
        now.mockRestore()
      }
    } finally {
      db.close()
    }
  })

  it('rearms a selector whose deadline passes after pruning', () => {
    const db = initializeDatabase(':memory:')
    try {
      const { fault } = armHold(db)
      const now = passDeadlineAfterPruning(fault)
      try {
        const next = createRestFault(db, {
          method: 'POST',
          path: fault.path,
          mode: 'hold',
          timeout_ms: 60_000,
          times: 1,
          status: 504,
          code: 0,
          message: 'Held',
        })
        expect(next).toMatchObject({ remaining: 1 })
      } finally {
        now.mockRestore()
      }
    } finally {
      db.close()
    }
  })

  it.each(['claim', 'release'])(
    'rechecks the owning bot inside the %s transaction',
    async (action) => {
      const db = initializeDatabase(':memory:')
      try {
        const { fault, consumed } = armHold(db)
        seedBot(db, 'Bot successor', '111111111111111112')
        const runtime = getRestFaultRuntime(db)
        const pending = runtime.wait(consumed, new AbortController().signal)
        const prune = runtime.prune.bind(runtime)
        // Another connection reassigns the guild right after the first pruning.
        const reassigned = vi
          .spyOn(runtime, 'prune')
          .mockImplementationOnce(() => {
            prune()
            db.prepare('UPDATE guilds SET bot_token = ? WHERE id = ?').run(
              'Bot successor',
              fault.guild_id
            )
          })
        const result =
          action === 'claim'
            ? consumeRestFault(db, 'POST', fault.path, 'Bot held')
            : releaseRestFault(db, fault.id)
        expect(result).toBeUndefined()
        reassigned.mockRestore()
        expect(getRestFault(db, fault.id)).toBeUndefined()
        await pending
      } finally {
        db.close()
      }
    }
  )

  it('locks the database before reading the schema it migrates', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rest-hold-migration-'))
    const dbPath = path.join(directory, 'faults.db')
    const legacy = initializeDatabase(dbPath)
    legacy.exec('ALTER TABLE test_rest_faults DROP COLUMN releases')
    legacy.close()
    // Fails immediately instead of waiting for the initializer's lock.
    const competitor = new BetterSqlite3(dbPath, { timeout: 0 })
    /** The unmocked statement runner. */
    const run = Reflect.get(BetterSqlite3.prototype, 'exec')
    let competing: unknown
    const exec = vi
      .spyOn(BetterSqlite3.prototype, 'exec')
      .mockImplementation(function (this: Database, source: string) {
        // Another initializer tries the same change after our column read.
        if (source.includes('ADD COLUMN releases'))
          try {
            run.call(competitor, source)
          } catch (error) {
            competing = error
          }
        return run.call(this, source)
      })
    try {
      const db = initializeDatabase(dbPath)
      expect(competing).toMatchObject({ code: 'SQLITE_BUSY' })
      expect(armHold(db).consumed).toMatchObject({ mode: 'hold' })
      db.close()
    } finally {
      exec.mockRestore()
      competitor.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('releases holds owned by several connections to the same database', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rest-hold-connection-'))
    const dbPath = path.join(directory, 'faults.db')
    const first = initializeDatabase(dbPath)
    let second: ReturnType<typeof initializeDatabase> | undefined
    try {
      const { fault, consumed } = armHold(first)
      const signal = new AbortController().signal
      const pending = getRestFaultRuntime(first).wait(consumed, signal)
      second = initializeDatabase(dbPath)
      const other = consumeRestFault(second, 'POST', fault.path, 'Bot held')
      if (!other) throw new Error('Fault was not consumed')
      const otherPending = getRestFaultRuntime(second).wait(other, signal)
      expect(releaseRestFault(second, fault.id)).toMatchObject({
        released: 2,
        state: 'exhausted',
        outcomes: { pending: 0, held: 2, responded: 2, cancelled: 0 },
      })
      await Promise.all([pending, otherPending])
      expect(releaseRestFault(first, fault.id)).toMatchObject({ released: 0 })
    } finally {
      if (second?.open) closeDatabase(second)
      closeDatabase(first)
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each([
    ['an unreleased', false, { disconnected: 1, responded: 0 }],
    ['a released', true, { disconnected: 0, responded: 1 }],
  ])(
    'records %s hold by what happened first when its client aborts',
    async (_name, released, ended) => {
      const db = initializeDatabase(':memory:')
      try {
        const { fault, consumed } = armHold(db)
        const controller = new AbortController()
        const pending = getRestFaultRuntime(db).wait(
          consumed,
          controller.signal
        )
        // A release another process committed, not yet observed by this one.
        if (released) commitForeignRelease(db, fault.id)
        controller.abort()
        await pending
        expect(getRestFault(db, fault.id)).toMatchObject({
          outcomes: { pending: 0, held: 1, cancelled: 0, ...ended },
        })
      } finally {
        db.close()
      }
    }
  )

  it.each([
    ['an unreleased', false, { cancelled: 1, responded: 0 }],
    ['a released', true, { cancelled: 0, responded: 1 }],
  ])(
    'disarms and records %s hold on shutdown, retaining evidence after reopening',
    async (_name, released, ended) => {
      const directory = mkdtempSync(path.join(tmpdir(), 'rest-hold-shutdown-'))
      const dbPath = path.join(directory, 'faults.db')
      let db = initializeDatabase(dbPath)
      try {
        const { fault, consumed } = armHold(db)
        const runtime = getRestFaultRuntime(db)
        const pending = runtime.wait(consumed, new AbortController().signal)
        // A release another process committed, not yet observed by this one.
        if (released) commitForeignRelease(db, fault.id)
        runtime.shutdown()
        await pending
        db.close()
        db = initializeDatabase(dbPath)
        expect(getRestFault(db, fault.id)).toMatchObject({
          mode: 'hold',
          expires_at: fault.expires_at,
          remaining: 0,
          consumed: 1,
          state: 'exhausted',
          outcomes: { pending: 0, held: 1, delayed: 0, ...ended },
        })
        expect(releaseRestFault(db, fault.id)).toMatchObject({ released: 0 })
      } finally {
        db.close()
        rmSync(directory, { recursive: true, force: true })
      }
    }
  )

  it('caps live delay resources and clears every timer and listener on shutdown', async () => {
    const db = initializeDatabase(':memory:')
    try {
      const token = 'Bot capacity'
      seedBot(db, token)
      const guild = seedGuild(db, token)
      const runtime = getRestFaultRuntime(db)
      const pending: Promise<void>[] = []
      const faults: string[] = []
      for (let group = 0; group < 3; group++) {
        const channel = seedChannel(
          db,
          guild,
          String(333_333_333_333_333_333n + BigInt(group))
        )
        const selector = `/channels/${channel}/messages`
        const fault = createRestFault(db, {
          method: 'POST',
          path: selector,
          mode: 'delay',
          delay_ms: 60_000,
          timeout_ms: 60_000,
          times: 100,
          status: 504,
          code: 0,
          message: 'Delayed',
        })
        if (typeof fault === 'string') throw new Error(fault)
        faults.push(fault.id)
        for (let i = 0; i < (group === 2 ? 57 : 100); i++) {
          const consumed = consumeRestFault(db, 'POST', selector, token)
          if (!consumed) throw new Error('Fault was not consumed')
          pending.push(runtime.wait(consumed, new AbortController().signal))
        }
      }
      expect(getRestFault(db, faults[2])).toMatchObject({
        consumed: 57,
        outcomes: { pending: 56, delayed: 56, cancelled: 1 },
      })
      runtime.shutdown()
      await Promise.all(pending)
      for (const id of faults)
        expect(getRestFault(db, id)).toMatchObject({
          remaining: 0,
          outcomes: { pending: 0 },
        })
      runtime.shutdown()
    } finally {
      db.close()
    }
  })

  it('preserves legacy controls and counters while admitting independent GET owners', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'rest-fault-migration-'))
    const dbPath = path.join(directory, 'faults.db')
    const token = 'Bot legacy'
    let db = initializeDatabase(dbPath)
    try {
      seedBot(db, token)
      const guild = seedGuild(db, token)
      const otherToken = 'Bot other'
      seedBot(db, otherToken, '111111111111111112')
      const otherGuild = seedGuild(db, otherToken, '222222222222222223')
      db.exec(`
        DROP INDEX idx_active_rest_fault;
        DROP INDEX idx_active_rest_get_fault;
        DROP INDEX idx_active_rest_dm_fault;
        CREATE UNIQUE INDEX idx_active_rest_fault
          ON test_rest_faults(method, path) WHERE remaining > 0;
      `)
      const legacyPath = `/guilds/${guild}/members/123`
      const configuration = {
        status: 403,
        code: 50_013,
        message: 'Missing Permissions',
        times: 2,
      }
      const legacy = createRestFault(db, {
        method: 'PATCH',
        path: legacyPath,
        ...configuration,
      })
      expect(legacy).toMatchObject({ remaining: 2, consumed: 0 })
      if (typeof legacy === 'string') throw new Error(legacy)
      consumeRestFault(db, 'PATCH', legacyPath)
      for (const column of [
        'query',
        'options',
        'outcomes',
        'expires_at',
        'owner_token',
        'pending_owners',
        'releases',
      ])
        db.exec(`ALTER TABLE test_rest_faults DROP COLUMN ${column}`)
      db.close()
      db = initializeDatabase(dbPath)
      expect(getRestFault(db, legacy.id)).toMatchObject({
        remaining: 1,
        consumed: 1,
      })
      expect(
        createRestFault(db, {
          method: 'PATCH',
          path: legacyPath,
          ...configuration,
        })
      ).toBe('CONFLICT')
      const userPath = '/users/123'
      const own = createRestFault(db, {
        method: 'GET',
        path: userPath,
        guild_id: guild,
        ...configuration,
      })
      const other = createRestFault(db, {
        method: 'GET',
        path: userPath,
        guild_id: otherGuild,
        ...configuration,
      })
      expect(own).toMatchObject({ guild_id: guild })
      expect(other).toMatchObject({ guild_id: otherGuild })
      if (typeof own === 'string' || typeof other === 'string')
        throw new Error('Unexpected scope conflict')
      const pagePath = `/guilds/${guild}/members`
      const pageQuery = { limit: 2, after: '555555555555555555' }
      const page = createRestFault(db, {
        method: 'GET',
        path: pagePath,
        query: pageQuery,
        ...configuration,
      })
      if (typeof page === 'string') throw new Error(page)
      consumeRestFault(
        db,
        'GET',
        pagePath,
        token,
        new URLSearchParams('after=555555555555555555&limit=2')
      )
      db.close()
      db = initializeDatabase(dbPath)
      expect(getRestFault(db, page.id)).toMatchObject({
        query: pageQuery,
        remaining: 1,
        consumed: 1,
      })
      expect(
        createRestFault(db, {
          method: 'GET',
          path: pagePath,
          query: pageQuery,
          ...configuration,
        })
      ).toBe('CONFLICT')
      expect(consumeRestFault(db, 'GET', userPath, otherToken)).toMatchObject({
        id: other.id,
        remaining: 1,
        consumed: 1,
      })
      expect(getRestFault(db, own.id)).toMatchObject({
        remaining: 2,
        consumed: 0,
      })
      expect(
        consumeRestFault(db, 'PATCH', legacyPath, otherToken)
      ).toMatchObject({ id: legacy.id, remaining: 0, consumed: 2 })
    } finally {
      db.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
