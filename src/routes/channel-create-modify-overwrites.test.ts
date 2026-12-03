import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gatewayBus } from '../gateway/bus'
import {
  createGuildChannel,
  getChannel,
  updateChannel,
  type ChannelObject,
} from '../services/channels'
import { getMessageSendError } from '../services/message-permissions'
import {
  createFullTestApp,
  seedBot,
  seedGuild,
  seedMember,
  seedRole,
  seedVoiceChannel,
  seedVoiceState,
} from '../test-helpers'

const TOKEN = 'Bot channel-overwrites'
const BOT_ID = '111111111111111111'
const HUMAN_OWNER = '999999999999999999'
const GUILD = '222222222222222222'
const ROLE = '444444444444444441'
const MEMBER = '444444444444444442'
const VIEW_CHANNEL = 1n << 10n
const SEND_MESSAGES = 1n << 11n
const CONNECT = 1n << 20n
const MOVE_MEMBERS = 1n << 24n

/** The member-counter overwrite: visible to everyone, joinable by nobody. */
const everyoneLocked = {
  id: GUILD,
  type: 0,
  allow: String(VIEW_CHANNEL),
  deny: String(CONNECT),
}

describe('permission_overwrites on channel create and modify', () => {
  let context: ReturnType<typeof createFullTestApp>
  let channel: string
  let events: { name: string; payload: Record<string, unknown> }[]

  beforeEach(() => {
    context = createFullTestApp()
    seedGuild(context.db, seedBot(context.db, TOKEN), GUILD)
    channel = seedVoiceChannel(context.db, GUILD)
    events = []
    const original = gatewayBus.emit.bind(gatewayBus)
    vi.spyOn(gatewayBus, 'emit').mockImplementation((name, payload) => {
      events.push({ name, payload })
      return original(name, payload)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    context.cleanup()
  })

  /** Sends an authenticated request through the assembled app. */
  async function api(
    path: string,
    method = 'GET',
    body?: unknown,
    prefix = '/api/v10'
  ): Promise<Response> {
    return context.app.request(prefix + path, {
      method,
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json' },
      body:
        body === undefined || typeof body === 'string'
          ? body
          : JSON.stringify(body),
    })
  }

  /** Creates a guild channel through REST. */
  function create(
    body: unknown,
    prefix?: string
  ): ReturnType<typeof context.app.request> {
    return api(`/guilds/${GUILD}/channels`, 'POST', body, prefix)
  }

  /** Modifies a channel through REST. */
  function modify(
    body: unknown,
    target = channel,
    prefix?: string
  ): ReturnType<typeof context.app.request> {
    return api(`/channels/${target}`, 'PATCH', body, prefix)
  }

  /** Reads a channel object from a response. */
  async function read(
    pending: Response | Promise<Response>
  ): Promise<ChannelObject> {
    const response = await pending
    return (await response.json()) as ChannelObject
  }

  /** Inserts overwrites directly, bypassing REST and the Gateway. */
  function seedOverwrites(
    ...overwrites: ChannelObject['permission_overwrites']
  ): void {
    for (const { id, type, allow, deny } of overwrites)
      context.db
        .prepare(
          'INSERT INTO channel_overwrites (channel_id, id, type, allow, deny) VALUES (?, ?, ?, ?, ?)'
        )
        .run(channel, id, type, allow, deny)
  }

  /** Snapshots all channel state to prove that nothing was written. */
  function snapshot(): unknown[] {
    return ['channels', 'channel_overwrites'].map((table) =>
      context.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    )
  }

  /** Channel mutation events published so far. */
  function channelEvents(): typeof events {
    return events.filter((event) => event.name.startsWith('channel.'))
  }

  /** Makes a human the owner so the bot needs real permissions. */
  function useHumanOwner(botPermissions: bigint): void {
    seedMember(context.db, GUILD, HUMAN_OWNER)
    seedMember(context.db, GUILD, BOT_ID)
    context.db
      .prepare('UPDATE guilds SET owner_id = ? WHERE id = ?')
      .run(HUMAN_OWNER, GUILD)
    context.db
      .prepare(
        `INSERT INTO roles (id, guild_id, name, position, permissions)
         VALUES (?, ?, '@everyone', 0, ?)`
      )
      .run(GUILD, GUILD, String(VIEW_CHANNEL | SEND_MESSAGES | CONNECT))
    const role = seedRole(context.db, GUILD, 'bot-role')
    context.db
      .prepare('UPDATE roles SET permissions = ? WHERE id = ?')
      .run(String(botPermissions), role)
    context.db
      .prepare(
        'INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (?, ?, ?)'
      )
      .run(GUILD, BOT_ID, role)
  }

  describe('Create Guild Channel', () => {
    it.each(['/api/v10', '/api', ''])(
      'persists overwrites and publishes them under "%s"',
      async (prefix) => {
        const response = await create(
          {
            name: 'members: 5',
            type: 2,
            permission_overwrites: [
              everyoneLocked,
              { id: MEMBER, type: 1, allow: String(CONNECT) },
            ],
          },
          prefix
        )
        expect(response.status).toBe(201)
        const created = (await response.json()) as ChannelObject
        const expected = [
          everyoneLocked,
          { id: MEMBER, type: 1, allow: String(CONNECT), deny: '0' },
        ]
        expect(created.permission_overwrites).toEqual(expected)
        expect(await read(api(`/channels/${created.id}`))).toEqual(created)
        const list = await api(`/guilds/${GUILD}/channels`)
        const listed = (await list.json()) as ChannelObject[]
        expect(listed.find((item) => item.id === created.id)).toEqual(created)
        expect(channelEvents()).toEqual([
          { name: 'channel.create', payload: { channel: created } },
        ])
      }
    )

    it('denies CONNECT to @everyone for the existing voice permission checks', async () => {
      useHumanOwner(MOVE_MEMBERS)
      const target = seedMember(context.db, GUILD)
      seedVoiceState(context.db, GUILD, target, channel)
      const locked = await read(
        create({
          name: 'locked',
          type: 2,
          permission_overwrites: [everyoneLocked],
        })
      )
      const open = await read(create({ name: 'open', type: 2 }))

      /** Moves the connected member with the bot's own permissions. */
      const move = (destination: string) =>
        api(`/guilds/${GUILD}/members/${target}`, 'PATCH', {
          channel_id: destination,
        })

      const denied = await move(locked.id)
      expect(denied.status).toBe(403)
      await expect(denied.json()).resolves.toMatchObject({ code: 50_013 })
      const allowed = await move(open.id)
      expect(allowed.status).toBe(200)
    })

    it('feeds message permission checks', async () => {
      useHumanOwner(0n)
      const created = await read(
        create({
          name: 'read-only',
          permission_overwrites: [
            { id: GUILD, type: 0, deny: String(SEND_MESSAGES) },
          ],
        })
      )
      expect(getMessageSendError(context.db, created.id, BOT_ID)?.status).toBe(
        403
      )
    })

    it.each([undefined, null, []])(
      'creates a channel without overwrites for %j',
      async (value) => {
        const response = await create({
          name: 'plain',
          permission_overwrites: value,
        })
        expect(response.status).toBe(201)
        const created = (await response.json()) as ChannelObject
        expect(created.permission_overwrites).toEqual([])
        expect(await read(api(`/channels/${created.id}`))).toEqual(created)
        expect(channelEvents()).toHaveLength(1)
      }
    )

    it.each([11, 99])(
      'persists no overwrites for unsupported type %i in the service',
      (type) => {
        const created = createGuildChannel(context.db, {
          guildId: GUILD,
          name: 'unsupported',
          type,
          position: 0,
          permissionOverwrites: [everyoneLocked],
        })
        expect(created.permission_overwrites).toEqual([])
        expect(getChannel(context.db, created.id)).toEqual(created)
      }
    )

    it('keeps unquoted 19-digit IDs exact and accepts integer bit sets', async () => {
      const response = await create(
        '{"name":"precise","permission_overwrites":[{"id":1513052391153471489,"type":0,"allow":1024,"deny":1048576},{"id":1513052391153471491,"type":1,"allow":null,"deny":null}]}'
      )
      expect(response.status).toBe(201)
      const created = (await response.json()) as ChannelObject
      expect(created.permission_overwrites).toEqual([
        { id: '1513052391153471489', type: 0, allow: '1024', deny: '1048576' },
        { id: '1513052391153471491', type: 1, allow: '0', deny: '0' },
      ])
    })

    it('lets the last entry win for a repeated ID, like repeated PUTs', async () => {
      const created = await read(
        create({
          name: 'repeated',
          permission_overwrites: [
            { id: ROLE, type: 0, allow: '1024' },
            { id: ROLE, type: 1, deny: '2048' },
          ],
        })
      )
      expect(created.permission_overwrites).toEqual([
        { id: ROLE, type: 1, allow: '0', deny: '2048' },
      ])
    })
  })

  describe('Modify Channel', () => {
    const roleOverwrite = { id: ROLE, type: 0, allow: '1024', deny: '0' }
    const memberOverwrite = { id: MEMBER, type: 1, allow: '0', deny: '2048' }

    beforeEach(() => {
      seedOverwrites(
        { id: GUILD, type: 0, allow: '0', deny: '0' },
        roleOverwrite,
        memberOverwrite
      )
    })

    it.each(['/api/v10', '/api', ''])(
      'replaces the whole set with other updates in one CHANNEL_UPDATE under "%s"',
      async (prefix) => {
        const response = await modify(
          {
            name: 'members: 6',
            user_limit: 3,
            permission_overwrites: [everyoneLocked, roleOverwrite],
          },
          channel,
          prefix
        )
        expect(response.status).toBe(200)
        const updated = (await response.json()) as ChannelObject
        expect(updated).toMatchObject({
          name: 'members: 6',
          user_limit: 3,
          permission_overwrites: [everyoneLocked, roleOverwrite],
        })
        expect(await read(api(`/channels/${channel}`))).toEqual(updated)
        expect(channelEvents()).toEqual([
          { name: 'channel.update', payload: { channel: updated } },
        ])
      }
    )

    it('applies an overwrite-only edit', async () => {
      const updated = await read(
        modify({ permission_overwrites: [memberOverwrite] })
      )
      expect(updated.permission_overwrites).toEqual([memberOverwrite])
      expect(updated.name).toBe('voice-channel')
      expect(channelEvents()).toHaveLength(1)
    })

    it('keeps the overwrites when the field is omitted', async () => {
      const before = getChannel(context.db, channel)?.permission_overwrites
      const updated = await read(modify({ name: 'renamed' }))
      expect(updated.name).toBe('renamed')
      expect(updated.permission_overwrites).toEqual(before)
      expect(updated.permission_overwrites).toHaveLength(3)
    })

    it.each([[[]], [null]])('removes every overwrite for %j', async (value) => {
      const updated = await read(modify({ permission_overwrites: value }))
      expect(updated.permission_overwrites).toEqual([])
      expect(getChannel(context.db, channel)?.permission_overwrites).toEqual([])
      expect(channelEvents()).toHaveLength(1)
    })

    it('leaves other channels untouched', async () => {
      const sibling = await read(
        create({ name: 'sibling', permission_overwrites: [everyoneLocked] })
      )
      await modify({ permission_overwrites: [] })
      expect(getChannel(context.db, sibling.id)?.permission_overwrites).toEqual(
        [everyoneLocked]
      )
    })

    it.each([0, 4, 5, 13, 15, 16])(
      'applies overwrites to guild channel type %i',
      async (type) => {
        context.db
          .prepare('UPDATE channels SET type = ? WHERE id = ?')
          .run(type, channel)
        const updated = await read(
          modify({ permission_overwrites: [everyoneLocked] })
        )
        expect(updated.permission_overwrites).toEqual([everyoneLocked])
      }
    )

    it('rechecks the stored channel type when persisting', () => {
      context.db
        .prepare('UPDATE channels SET type = 11 WHERE id = ?')
        .run(channel)
      const before = getChannel(context.db, channel)?.permission_overwrites
      const updated = updateChannel(context.db, channel, {
        permission_overwrites: [everyoneLocked],
      })
      expect(updated?.permission_overwrites).toEqual(before)
    })

    it('ignores the field on unrecognized channel types', async () => {
      for (const value of [[everyoneLocked], 'invalid']) {
        const response = await create({
          name: 'unknown',
          type: 99,
          permission_overwrites: value,
        })
        expect(response.status).toBe(201)
        const created = (await response.json()) as ChannelObject
        expect(created.permission_overwrites).toEqual([])
        const updated = await read(
          modify({ permission_overwrites: value }, created.id)
        )
        expect(updated.permission_overwrites).toEqual([])
      }
    })

    it('ignores the field on threads and DM channels', async () => {
      const insert = context.db.prepare(
        'INSERT INTO channels (id, guild_id, type) VALUES (?, ?, ?)'
      )
      insert.run('777777777777777776', GUILD, 11)
      insert.run('777777777777777777', null, 1)
      for (const target of ['777777777777777776', '777777777777777777']) {
        for (const value of [[everyoneLocked], 'invalid']) {
          const response = await modify(
            { permission_overwrites: value },
            target
          )
          expect(response.status).toBe(200)
          expect(getChannel(context.db, target)?.permission_overwrites).toEqual(
            []
          )
        }
      }
    })

    it('returns 404 for an unknown channel', async () => {
      const before = snapshot()
      const response = await modify(
        { permission_overwrites: [everyoneLocked] },
        '999999999999999998'
      )
      expect(response.status).toBe(404)
      expect(snapshot()).toEqual(before)
    })

    it('answers an unknown channel without opening a write transaction', () => {
      const transaction = vi.spyOn(context.db, 'transaction')
      expect(updateChannel(context.db, '999999999999999998', {})).toBeNull()
      expect(transaction).not.toHaveBeenCalled()
    })

    it('only reads when there is nothing to apply', () => {
      context.db
        .prepare(
          'INSERT INTO channels (id, guild_id, type) VALUES (?, NULL, 1)'
        )
        .run('777777777777777777')
      context.db.pragma('query_only = ON')
      expect(updateChannel(context.db, channel, {})?.id).toBe(channel)
      expect(
        updateChannel(context.db, '777777777777777777', {
          permission_overwrites: [everyoneLocked],
        })?.permission_overwrites
      ).toEqual([])
      expect(() =>
        updateChannel(context.db, channel, { permission_overwrites: [] })
      ).toThrow(/readonly/)
      context.db.pragma('query_only = OFF')
      expect(channelEvents()).toHaveLength(2)
    })

    it('requires authentication', async () => {
      const before = snapshot()
      const response = await context.app.request(
        `/api/v10/channels/${channel}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ permission_overwrites: [] }),
        }
      )
      expect(response.status).toBe(401)
      expect(snapshot()).toEqual(before)
    })

    it('rolls back the other fields when persisting overwrites fails', async () => {
      context.db.exec(
        `CREATE TRIGGER reject_overwrite BEFORE INSERT ON channel_overwrites
         BEGIN SELECT RAISE(ABORT, 'rejected'); END`
      )
      const before = snapshot()
      const response = await modify({
        name: 'half-applied',
        permission_overwrites: [everyoneLocked],
      })
      expect(response.status).toBe(500)
      const failedCreate = await create({
        name: 'half-created',
        permission_overwrites: [everyoneLocked],
      })
      expect(failedCreate.status).toBe(500)
      expect(snapshot()).toEqual(before)
      expect(channelEvents()).toEqual([])
    })
  })

  describe('validation', () => {
    const valid = { id: ROLE, type: 0 }

    it.each([
      ['a non-array', 'nope', ['_errors']],
      ['an object', {}, ['_errors']],
      [
        'too many entries',
        Array.from({ length: 101 }, (_, index) => ({
          id: String(1000 + index),
          type: 0,
        })),
        ['_errors'],
      ],
      ['a non-object entry', [valid, null], ['1', '_errors']],
      ['an array entry', [[]], ['0', '_errors']],
      ['a missing id', [{ type: 0 }], ['0', 'id']],
      ['a null id', [{ id: null, type: 0 }], ['0', 'id']],
      ['a non-snowflake id', [{ id: 'everyone', type: 0 }], ['0', 'id']],
      ['a missing type', [valid, { id: MEMBER }], ['1', 'type']],
      ['an unknown type', [{ id: ROLE, type: 2 }], ['0', 'type']],
      ['a string type', [{ id: ROLE, type: '0' }], ['0', 'type']],
      ['a non-numeric allow', [{ ...valid, allow: 'all' }], ['0', 'allow']],
      ['a negative deny', [{ ...valid, deny: -1 }], ['0', 'deny']],
    ])('rejects %s without changing anything', async (_label, value, path) => {
      seedOverwrites({ id: ROLE, type: 0, allow: '1024', deny: '0' })
      const before = snapshot()
      const responses = [
        await create({ name: 'invalid', permission_overwrites: value }),
        await modify({ name: 'invalid', permission_overwrites: value }),
      ]
      for (const response of responses) {
        expect(response.status).toBe(400)
        const body = (await response.json()) as {
          code: number
          message: string
          errors: Record<string, unknown>
        }
        expect(body).toMatchObject({
          code: 50_035,
          message: 'Invalid Form Body',
        })
        expect(body.errors).toHaveProperty(['permission_overwrites', ...path])
      }
      expect(snapshot()).toEqual(before)
      expect(channelEvents()).toEqual([])
    })

    it('reports every invalid entry and field', async () => {
      const response = await create({
        name: 'invalid',
        permission_overwrites: [{ type: 3 }, valid, { ...valid, deny: 'x' }],
      })
      const body = (await response.json()) as {
        errors: { permission_overwrites: Record<string, object> }
      }
      expect(Object.keys(body.errors.permission_overwrites)).toEqual(['0', '2'])
      expect(Object.keys(body.errors.permission_overwrites['0'])).toEqual([
        'id',
        'type',
      ])
    })

    it('accepts IDs of unknown roles and members, like the PUT route', async () => {
      const unknown = [
        { id: '123', type: 0, allow: '0', deny: '0' },
        { id: '456', type: 1, allow: '0', deny: '0' },
      ]
      const updated = await read(modify({ permission_overwrites: unknown }))
      expect(updated.permission_overwrites).toEqual(unknown)
    })
  })
})
