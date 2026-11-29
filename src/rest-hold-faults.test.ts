import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { GatewayIntentBits } from 'discord-api-types/v10'
import {
  createRealServer,
  seedBot,
  seedChannel,
  seedGuild,
  seedMessage,
  type RealServerContext,
} from './test-helpers'
import { GatewayOp } from './gateway/opcodes'
import type { ReleasedRestFault, RestFault } from './services/rest-faults'
import type { RestObservationSnapshot } from './services/rest-observations'

const token = 'Bot hold-owner'
const otherToken = 'Bot hold-other'
const botId = '100000000000000001'
const otherBotId = '100000000000000002'
const failure = { message: 'Transport failure', code: 0 }

/** Buffers Gateway frames and bounds each wait. */
function reader(ws: WebSocket): () => Promise<Record<string, unknown>> {
  const frames: Record<string, unknown>[] = []
  const waiting: ((frame: Record<string, unknown>) => void)[] = []
  ws.on('message', (raw: Buffer) => {
    const frame = JSON.parse(raw.toString()) as Record<string, unknown>
    const resolve = waiting.shift()
    if (resolve) resolve(frame)
    else frames.push(frame)
  })
  return () =>
    new Promise((resolve, reject) => {
      const frame = frames.shift()
      if (frame) {
        resolve(frame)
        return
      }
      const timer = setTimeout(() => {
        reject(new Error('Gateway frame timed out'))
      }, 2000)
      waiting.push((next) => {
        clearTimeout(timer)
        resolve(next)
      })
    })
}

describe('held REST faults over real HTTP', () => {
  let server: RealServerContext
  let guild: string
  let channel: string
  let message: string
  let path: string
  const sockets: WebSocket[] = []

  /** Sends bounded real HTTP requests through the production middleware. */
  function request(
    route: string,
    method = 'GET',
    body?: unknown,
    auth = token,
    signal: AbortSignal = AbortSignal.timeout(5000)
  ): Promise<Response> {
    return fetch(server.baseUrl + route, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  }

  /** Returns the HTTP status after a request completes. */
  async function status(...args: Parameters<typeof request>): Promise<number> {
    const response = await request(...args)
    return response.status
  }

  /** Starts a request that a hold may keep open and tracks its completion. */
  function start(route = path, signal?: AbortSignal) {
    let settled = false
    const response = request(route, 'DELETE', undefined, token, signal).finally(
      () => {
        settled = true
      }
    )
    // A test that fails early leaves the request to be ended by cleanup.
    response.catch(() => undefined)
    return { response, settled: (): boolean => settled }
  }

  /** Reads the status and Discord error body of a held attempt. */
  async function outcome(held: ReturnType<typeof start>) {
    const response = await held.response
    return { status: response.status, body: await response.json() }
  }

  /** Arms a hold on the bot's message deletion. */
  async function arm(
    overrides: Record<string, unknown> = {}
  ): Promise<RestFault> {
    const response = await request('/_test/rest-faults', 'POST', {
      method: 'DELETE',
      path,
      mode: 'hold',
      ...overrides,
    })
    expect(response.status).toBe(201)
    return response.json() as Promise<RestFault>
  }

  /** Reads retained configuration and counters without consuming a fault. */
  async function inspect(id: string): Promise<RestFault> {
    const response = await request(`/_test/rest-faults/${id}`)
    expect(response.status).toBe(200)
    return response.json() as Promise<RestFault>
  }

  /** Releases a control's held attempts through the public control API. */
  async function release(id: string): Promise<ReleasedRestFault> {
    const response = await request(`/_test/rest-faults/${id}/release`, 'POST')
    expect(response.status).toBe(200)
    return response.json() as Promise<ReleasedRestFault>
  }

  /** Waits for held arrivals instead of guessing when a request landed. */
  async function holding(id: string, pending = 1): Promise<void> {
    await expect
      .poll(() => inspect(id), { timeout: 2000 })
      .toMatchObject({ state: 'holding', outcomes: { pending } })
  }

  /** Whether the target message is still stored. */
  function stored(id = message): boolean {
    return (
      server.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id) !==
      undefined
    )
  }

  /** Identifies a Gateway session that receives guild message events. */
  async function connect() {
    const ws = new WebSocket(server.baseUrl.replace('http://', 'ws://'))
    sockets.push(ws)
    const next = reader(ws)
    const hello = await next()
    expect(hello.op).toBe(GatewayOp.Hello)
    ws.send(
      JSON.stringify({
        op: GatewayOp.Identify,
        d: { token, intents: GatewayIntentBits.GuildMessages },
      })
    )
    const ready = await next()
    expect(ready.t).toBe('READY')
    /** Asserts no dispatch is queued ahead of a heartbeat acknowledgement. */
    const barrier = async (): Promise<void> => {
      ws.send(JSON.stringify({ op: GatewayOp.Heartbeat, d: null }))
      const ack = await next()
      expect(ack.op).toBe(GatewayOp.HeartbeatAck)
    }
    return { next, barrier }
  }

  beforeEach(async () => {
    server = await createRealServer()
    seedBot(server.db, token, botId)
    seedBot(server.db, otherToken, otherBotId)
    guild = seedGuild(server.db, token)
    channel = seedChannel(server.db, guild)
    message = seedMessage(server.db, channel, botId, token)
    path = `/channels/${channel}/messages/${message}`
  })

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate()
    await server.close()
  })

  it('answers a held DELETE with 502 only after the message was deleted natively', async () => {
    const client = await connect()
    const created = await request('/_test/rest-observations', 'POST', {
      method: 'DELETE',
      path,
    })
    expect(created.status).toBe(201)
    const { id: observation } = (await created.json()) as { id: string }
    /** Reads the answered requests counted so far. */
    const observed = async () => {
      const response = await request(`/_test/rest-observations/${observation}`)
      const snapshot = (await response.json()) as RestObservationSnapshot
      return snapshot.requests.map((entry) => entry.status)
    }
    const fault = await arm({ status: 502 })

    const held = start('/api/v10' + path)
    await holding(fault.id)
    expect(stored()).toBe(true)
    await client.barrier()

    expect(await status('/api/v10' + path, 'DELETE')).toBe(204)
    await expect(client.next()).resolves.toMatchObject({
      t: 'MESSAGE_DELETE',
      d: { id: message, channel_id: channel, guild_id: guild },
    })
    expect(await inspect(fault.id)).toMatchObject({
      state: 'holding',
      remaining: 0,
      consumed: 1,
      outcomes: { pending: 1, held: 1, delayed: 0, responded: 0 },
    })
    expect(held.settled()).toBe(false)
    expect(await observed()).toEqual([204])

    expect(await release(fault.id)).toMatchObject({
      id: fault.id,
      released: 1,
      state: 'exhausted',
      outcomes: {
        pending: 0,
        held: 1,
        responded: 1,
        cancelled: 0,
        disconnected: 0,
      },
    })
    expect(await outcome(held)).toEqual({ status: 502, body: failure })

    const retry = await request('/api/v10' + path, 'DELETE')
    expect(retry.status).toBe(404)
    await expect(retry.json()).resolves.toMatchObject({ code: 10_008 })
    await client.barrier()
    expect(await observed()).toEqual([204, 502, 404])
  })

  it('reports the hold policy defaults and keeps the evidence uncached', async () => {
    const fault = await arm()
    expect(fault).toMatchObject({
      mode: 'hold',
      status: 504,
      code: 0,
      message: 'Transport failure',
      times: 1,
      timeout_ms: 30_000,
      remaining: 1,
      consumed: 0,
      state: 'armed',
      guild_id: guild,
      channel_id: channel,
      outcomes: {
        pending: 0,
        delayed: 0,
        held: 0,
        responded: 0,
        cancelled: 0,
        disconnected: 0,
      },
    })
    expect(fault).not.toHaveProperty('delay_ms')
    expect(fault).not.toHaveProperty('retry_after')
    expect(fault).not.toHaveProperty('global')
    expect(JSON.stringify(fault)).not.toContain(token)
    const response = await request(`/_test/rest-faults/${fault.id}`)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('answers the configured error after release', async () => {
    const policy = { status: 503, code: 7, message: 'Held upstream' }
    const fault = await arm(policy)
    const held = start()
    await holding(fault.id)
    await release(fault.id)
    expect(await outcome(held)).toEqual({
      status: 503,
      body: { code: 7, message: 'Held upstream' },
    })
    expect(stored()).toBe(true)
  })

  it.each([
    { delay_ms: 1 },
    { delay_ms: null },
    { retry_after: 1 },
    { retry_after: null },
    { global: true },
    { global: false },
    { timeout_ms: null },
    { timeout_ms: 0 },
    { timeout_ms: 60_001 },
    { timeout_ms: 1.5 },
    { status: 200 },
    { status: null },
    { code: -1 },
    { code: null },
    { message: '' },
    { message: null },
    { times: 0 },
    { times: 101 },
  ])('rejects the invalid hold policy %j', async (override) => {
    const response = await request('/_test/rest-faults', 'POST', {
      method: 'DELETE',
      path,
      mode: 'hold',
      ...override,
    })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      message: '400: Bad Request',
      code: 0,
    })
  })

  it('answers 404 when releasing an unknown or removed control', async () => {
    const fault = await arm()
    expect(await status(`/_test/rest-faults/${fault.id}`, 'DELETE')).toBe(204)
    for (const id of ['1', fault.id]) {
      const response = await request(`/_test/rest-faults/${id}/release`, 'POST')
      expect(response.status).toBe(404)
      await expect(response.json()).resolves.toEqual({
        message: '404: Not Found',
        code: 0,
      })
    }
  })

  it.each([
    ['legacy', { status: 500, code: 0, message: 'Failed' }],
    ['rate_limit', { mode: 'rate_limit', retry_after: 1 }],
    ['delay', { mode: 'delay', delay_ms: 60_000 }],
    ['disconnect', { mode: 'disconnect' }],
  ])('releases nothing from a %s control', async (_name, policy) => {
    const fault = await arm({ mode: undefined, ...policy })
    expect(await release(fault.id)).toEqual({ ...fault, released: 0 })
    expect(await inspect(fault.id)).toEqual(fault)
  })

  it('leaves a pending delay waiting when its control is released', async () => {
    const fault = await arm({ mode: 'delay', delay_ms: 60_000 })
    const delayed = start()
    await expect
      .poll(() => inspect(fault.id))
      .toMatchObject({ state: 'delaying' })
    expect(await release(fault.id)).toMatchObject({
      released: 0,
      state: 'delaying',
      outcomes: { pending: 1, delayed: 1, held: 0 },
    })
    expect(delayed.settled()).toBe(false)
    expect(await status(`/_test/rest-faults/${fault.id}`, 'DELETE')).toBe(204)
    expect(await outcome(delayed)).toEqual({ status: 504, body: failure })
  })

  it('does not pre-release attempts when nothing is held', async () => {
    const fault = await arm()
    expect(await release(fault.id)).toEqual({ ...fault, released: 0 })
    const held = start()
    await holding(fault.id)
    expect(held.settled()).toBe(false)
    expect(await release(fault.id)).toMatchObject({ released: 1 })
    expect(await release(fault.id)).toMatchObject({
      released: 0,
      state: 'exhausted',
      outcomes: { held: 1, responded: 1, pending: 0 },
    })
    expect(await outcome(held)).toEqual({ status: 504, body: failure })
  })

  it('releases held attempts together and holds later arrivals again', async () => {
    const client = await connect()
    const fault = await arm({ times: 3 })
    const first = [start(path), start('/api' + path)]
    await holding(fault.id, 2)
    expect(first.map((held) => held.settled())).toEqual([false, false])
    expect(await release(fault.id)).toMatchObject({
      released: 2,
      state: 'armed',
      remaining: 1,
      consumed: 2,
      outcomes: { pending: 0, held: 2, responded: 2 },
    })
    for (const held of first)
      expect(await outcome(held)).toEqual({ status: 504, body: failure })

    const later = start('/api/v10' + path)
    await holding(fault.id)
    expect(later.settled()).toBe(false)
    expect(await release(fault.id)).toMatchObject({
      released: 1,
      state: 'exhausted',
      outcomes: { pending: 0, held: 3, responded: 3 },
    })
    expect(await outcome(later)).toEqual({ status: 504, body: failure })
    await client.barrier()
    expect(stored()).toBe(true)

    expect(await status(path, 'DELETE')).toBe(204)
    await expect(client.next()).resolves.toMatchObject({ t: 'MESSAGE_DELETE' })
  })

  it('releases only the selected control, including after it was rearmed', async () => {
    const fault = await arm()
    const first = start()
    await holding(fault.id)
    const next = await arm()
    const second = start()
    await holding(next.id)
    expect(await release(next.id)).toMatchObject({ released: 1 })
    expect(await outcome(second)).toEqual({ status: 504, body: failure })
    expect(await inspect(fault.id)).toMatchObject({
      state: 'holding',
      outcomes: { pending: 1, responded: 0 },
    })
    expect(first.settled()).toBe(false)
    expect(await release(fault.id)).toMatchObject({ released: 1 })
    expect(await outcome(first)).toEqual({ status: 504, body: failure })
  })

  it.each([
    { mode: 'hold' },
    { mode: 'delay', delay_ms: 1 },
    { status: 500, code: 0, message: 'Failed' },
  ])('rejects an overlapping control %j', async (override) => {
    await arm()
    expect(
      await status('/_test/rest-faults', 'POST', {
        method: 'DELETE',
        path,
        ...override,
      })
    ).toBe(409)
  })

  it('holds only the owning bot’s exact request', async () => {
    const fault = await arm()
    expect(await status(path, 'DELETE', undefined, otherToken)).toBe(403)
    const sibling = seedMessage(server.db, channel, botId, token)
    expect(
      await status(`/channels/${channel}/messages/${sibling}`, 'DELETE')
    ).toBe(204)
    expect(await status(path)).toBe(200)
    expect(await inspect(fault.id)).toMatchObject({
      consumed: 0,
      state: 'armed',
    })
  })

  it('ends held attempts at the arming deadline', async () => {
    const fault = await arm({ times: 3, timeout_ms: 500, status: 502 })
    const held = start()
    expect(await outcome(held)).toEqual({ status: 502, body: failure })
    const expired = {
      state: 'expired',
      remaining: 0,
      consumed: 1,
      outcomes: { pending: 0, held: 1, cancelled: 1, responded: 0 },
    }
    expect(await inspect(fault.id)).toMatchObject(expired)
    expect(await release(fault.id)).toMatchObject({ ...expired, released: 0 })
    expect(stored()).toBe(true)
    expect(await status(path, 'DELETE')).toBe(204)
  })

  it.each([
    ['removal', 'DELETE', 'fault', undefined],
    ['reset', 'POST', '/_test/reset', {}],
    ['scoped reset', 'POST', '/_test/reset', { token }],
    ['setup deletion', 'DELETE', 'setup', undefined],
    ['guild deletion', 'DELETE', 'guild', undefined],
    ['channel deletion', 'DELETE', 'channel', undefined],
  ])(
    'ends a held attempt with its error on %s without resuming it',
    async (_name, method, target, body) => {
      const fault = await arm({ times: 2, status: 502 })
      const held = start()
      await holding(fault.id)
      const routes: Record<string, string> = {
        fault: `/_test/rest-faults/${fault.id}`,
        setup: `/_test/setup/${encodeURIComponent(token)}`,
        guild: `/guilds/${guild}`,
        channel: `/channels/${channel}`,
      }
      const removed = await request(routes[target] ?? target, method, body)
      expect(removed.status).toBeLessThan(300)
      expect(await outcome(held)).toEqual({ status: 502, body: failure })
      expect(await status(`/_test/rest-faults/${fault.id}`)).toBe(404)
      expect(
        await status(`/_test/rest-faults/${fault.id}/release`, 'POST')
      ).toBe(404)
      // Only removing the control alone leaves the fixtures to prove that.
      if (target === 'fault') expect(stored()).toBe(true)
    }
  )

  it('ends a held attempt with its error on shutdown', async () => {
    const fault = await arm({ status: 502 })
    const held = start()
    await holding(fault.id)
    const closing = server.close()
    expect(await outcome(held)).toEqual({ status: 502, body: failure })
    await closing
  })

  it('records a client abort during the hold and never resumes the request', async () => {
    const client = await connect()
    const fault = await arm()
    const controller = new AbortController()
    const held = start(path, controller.signal)
    const failed = expect(held.response).rejects.toThrow()
    await holding(fault.id)
    controller.abort(new Error('Client deadline expired'))
    await failed
    await expect
      .poll(() => inspect(fault.id))
      .toMatchObject({
        state: 'exhausted',
        outcomes: {
          pending: 0,
          held: 1,
          disconnected: 1,
          responded: 0,
          cancelled: 0,
        },
      })
    expect(await release(fault.id)).toMatchObject({ released: 0 })
    await client.barrier()
    expect(stored()).toBe(true)
    expect(await status(path, 'DELETE')).toBe(204)
  })

  it('shares the 256 live attempts with delays and fails excess holds immediately', async () => {
    const attempts: ReturnType<typeof start>[] = []
    /** Fills live slots in small batches so shared CI runners keep up. */
    async function fill(id: string, count: number): Promise<void> {
      for (let sent = 0; sent < count;) {
        const batch = Math.min(20, count - sent)
        for (let i = 0; i < batch; i++)
          attempts.push(start(path, AbortSignal.timeout(20_000)))
        sent += batch
        await expect
          .poll(() => inspect(id), { timeout: 5000 })
          .toMatchObject({ outcomes: { pending: sent } })
      }
    }
    const holds: [RestFault, number][] = []
    for (const count of [100, 100, 55]) {
      const fault = await arm({ times: count, timeout_ms: 60_000 })
      holds.push([fault, count])
      await fill(fault.id, count)
    }
    const delay = await arm({ mode: 'delay', delay_ms: 60_000 })
    await fill(delay.id, 1)

    for (const policy of [
      { mode: 'hold' },
      { mode: 'delay', delay_ms: 60_000 },
    ]) {
      const excess = await arm({ ...policy, status: 502 })
      expect(await outcome(start())).toEqual({ status: 502, body: failure })
      expect(await inspect(excess.id)).toMatchObject({
        state: 'exhausted',
        consumed: 1,
        outcomes: { pending: 0, held: 0, delayed: 0, cancelled: 1 },
      })
    }
    expect(attempts.filter((attempt) => attempt.settled())).toEqual([])

    for (const [fault, count] of holds)
      expect(await release(fault.id)).toMatchObject({
        released: count,
        outcomes: { pending: 0, held: count, responded: count },
      })
    expect(await status(`/_test/rest-faults/${delay.id}`, 'DELETE')).toBe(204)
    const statuses = await Promise.all(
      attempts.map(async (attempt) => {
        const response = await attempt.response
        await response.arrayBuffer()
        return response.status
      })
    )
    expect(statuses).toEqual(Array.from({ length: 256 }, () => 504))
    expect(stored()).toBe(true)

    // Freed slots admit a new hold.
    const replacement = await arm()
    const held = start()
    await holding(replacement.id)
    await release(replacement.id)
    expect(await outcome(held)).toEqual({ status: 504, body: failure })
  }, 30_000)
})
