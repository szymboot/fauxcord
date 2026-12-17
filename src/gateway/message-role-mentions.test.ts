import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { GatewayIntentBits } from 'discord-api-types/v10'
import {
  createTestGatewayServer,
  seedBot,
  seedChannel,
  seedGuild,
  seedRole,
} from '../test-helpers'
import { GatewayOp } from './opcodes'

/** Gateway frame fields read by these tests. */
interface Frame {
  op: number
  t: string | null
  d: unknown
}

describe('role mentions in message dispatches', () => {
  let server: Awaited<ReturnType<typeof createTestGatewayServer>> | undefined
  let ws: WebSocket | undefined

  afterEach(async () => {
    ws?.terminate()
    await server?.close()
  })

  it('delivers the same mention_roles as the REST responses', async () => {
    server = await createTestGatewayServer()
    const { db, url } = server
    const token = seedBot(db)
    const guild = seedGuild(db, token)
    const channel = seedChannel(db, guild)
    const content = `<@&${seedRole(db, guild, 'A')}> <@&${seedRole(db, guild, 'B')}>`

    ws = new WebSocket(url)
    const socket = ws
    const dispatches: Frame[] = []
    const ready = Promise.withResolvers<undefined>()
    const fence = Promise.withResolvers<undefined>()
    socket.on('message', (raw: Buffer) => {
      const frame = JSON.parse(raw.toString()) as Frame
      if (frame.t === 'READY') ready.resolve(undefined)
      else if (frame.op === GatewayOp.HeartbeatAck) fence.resolve(undefined)
      else if (frame.t?.startsWith('MESSAGE_')) dispatches.push(frame)
    })
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(
      JSON.stringify({
        op: GatewayOp.Identify,
        d: { token, intents: GatewayIntentBits.GuildMessages },
      })
    )
    await ready.promise

    const path = `${url.replace('ws://', 'http://')}/api/v10/channels/${channel}/messages`
    const responses: { id: string; mention_roles: string[] }[] = []
    for (const body of [
      { content, allowed_mentions: { parse: [] } },
      { embeds: [{ title: 'silent' }] },
      { content: content + '!' },
      { embeds: [{ title: 'pinged' }] },
    ]) {
      const response = await fetch(
        responses.length === 0 ? path : `${path}/${responses[0].id}`,
        {
          method: responses.length === 0 ? 'POST' : 'PATCH',
          headers: { Authorization: token, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      )
      expect(response.status).toBe(200)
      responses.push(
        (await response.json()) as { id: string; mention_roles: string[] }
      )
    }
    socket.send(JSON.stringify({ op: GatewayOp.Heartbeat, d: null }))
    await fence.promise

    expect(responses.map((message) => message.mention_roles.length)).toEqual([
      0, 0, 2, 2,
    ])
    expect(dispatches).toMatchObject(
      responses.map((message, index) => ({
        t: index === 0 ? 'MESSAGE_CREATE' : 'MESSAGE_UPDATE',
        d: { id: message.id, mention_roles: message.mention_roles },
      }))
    )
  })
})
