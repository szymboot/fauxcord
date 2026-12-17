import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createFullTestApp,
  seedBot,
  seedChannel,
  seedGuild,
  seedRole,
  seedWebhook,
  type FullTestContext,
} from '../test-helpers'
import { createMessage } from '../services/messages'

const HUMAN = '555555555555555555'
/** A Snowflake that JSON.parse would round when it is sent as a number. */
const BIG_ID = '1513052391153471489'

/** Fauxcord's own error for a malformed value. */
const badType: unknown = expect.objectContaining({ code: 'BASE_TYPE_BAD_TYPE' })

/** Message fields read by these tests. */
interface SentMessage {
  id: string
  content: string
  mention_roles: string[]
}

describe('role mentions of channel messages', () => {
  let context: FullTestContext
  let token: string
  let guild: string
  let channel: string
  let messagesPath: string
  /** IDs of role A (not mentionable) and role B (mentionable). */
  let roles: Record<'A' | 'B', string>

  beforeEach(() => {
    context = createFullTestApp()
    const { db } = context
    token = seedBot(db)
    guild = seedGuild(db, token)
    channel = seedChannel(db, guild)
    messagesPath = `/api/v10/channels/${channel}/messages`
    roles = { A: seedRole(db, guild, 'A'), B: seedRole(db, guild, 'B') }
    db.prepare('UPDATE roles SET mentionable = 1 WHERE id = ?').run(roles.B)
    db.prepare('INSERT INTO users (id, username, bot) VALUES (?, ?, 0)').run(
      HUMAN,
      'human'
    )
  })

  afterEach(() => {
    context.cleanup()
  })

  /** Sends a request as the bot; a string body is already serialized JSON. */
  async function request(
    method: string,
    path: string,
    body?: string | object
  ): Promise<{ status: number; json: unknown }> {
    const isForm = body instanceof FormData
    const response = await context.app.request(path, {
      method,
      headers: {
        Authorization: token,
        ...(!isForm && { 'Content-Type': 'application/json' }),
      },
      body: isForm || typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, json: text ? JSON.parse(text) : null }
  }

  /** Sends a message that must succeed and agree with a later read. */
  async function send(body: string | object): Promise<SentMessage> {
    const sent = await request('POST', messagesPath, body)
    expect(sent.status).toBe(200)
    const message = sent.json as SentMessage
    const stored = await request('GET', `${messagesPath}/${message.id}`)
    expect(stored.json).toEqual(message)
    return message
  }

  /** Edits a message and returns the mentions that a later read agrees with. */
  async function edit(id: string, body: string | object): Promise<string[]> {
    const path = `${messagesPath}/${id}`
    const edited = await request('PATCH', path, body)
    expect(edited.status).toBe(200)
    const stored = await request('GET', path)
    expect(stored.json).toEqual(edited.json)
    return (edited.json as SentMessage).mention_roles
  }

  /** Replaces `{A}` and `{B}` anywhere in a JSON value with the role IDs. */
  function fill<T>(template: T): T {
    return JSON.parse(
      JSON.stringify(template).replaceAll(
        /\{([AB])\}/g,
        (_match, name: 'A' | 'B') => roles[name]
      )
    ) as T
  }

  /** Compares role IDs as sets, and rules out duplicates. */
  function expectRoles(actual: string[], expected: string[]): void {
    expect(new Set(actual)).toEqual(new Set(fill(expected)))
    expect(actual).toHaveLength(expected.length)
  }

  it.each<[object, string[]]>([
    [{}, ['{A}', '{B}']],
    [{ allowed_mentions: null }, ['{A}', '{B}']],
    [{ allowed_mentions: {} }, []],
    [{ allowed_mentions: { parse: [] } }, []],
    [{ allowed_mentions: { parse: ['users'] } }, []],
    [{ allowed_mentions: { parse: ['roles'] } }, ['{A}', '{B}']],
    [{ allowed_mentions: { parse: [], roles: ['{A}'] } }, ['{A}']],
    [{ allowed_mentions: { roles: ['{A}'] } }, ['{A}']],
    [{ allowed_mentions: { roles: [] } }, []],
    [
      { content: '<@&{B}>', allowed_mentions: { parse: [], roles: ['{A}'] } },
      [],
    ],
    // Not measured: the spec allows null, and Discord documents that a falsy
    // ID list does not conflict with `parse`.
    [{ allowed_mentions: { parse: null, roles: null } }, []],
    [{ allowed_mentions: { parse: ['roles'], roles: [] } }, ['{A}', '{B}']],
    [{ allowed_mentions: { parse: ['roles'], roles: [null] } }, ['{A}', '{B}']],
    [{ allowed_mentions: { parse: [null], roles: [null, '{A}'] } }, ['{A}']],
  ])('applies %j on create', async (body, expected) => {
    const payload = fill({ content: '<@&{A}> <@&{B}>', ...body })
    const message = await send(payload)

    expectRoles(message.mention_roles, expected)
    expect(message.content).toBe(payload.content)
  })

  it.each<[string, object, string[]]>([
    [
      'repeated mentions',
      { content: '<@&{B}> <@&{A}> <@&{B}>' },
      ['{A}', '{B}'],
    ],
    ['an unknown role', { content: '<@&1>' }, []],
    ['inline code', { content: '`<@&{A}>` <@&{B}>' }, ['{B}']],
    ['double-backtick code', { content: '``a ` <@&{A}>`` <@&{B}>' }, ['{B}']],
    ['a fenced block', { content: '```\n<@&{A}>\n``` <@&{B}>' }, ['{B}']],
    ['an unclosed backtick', { content: '` <@&{A}>' }, ['{A}']],
    ['code inside a mention', { content: '<@`x`&{A}>' }, []],
    [
      'embeds only',
      { content: '', embeds: [{ description: '<@&{A}> <@&{B}>' }] },
      [],
    ],
  ])('resolves %s', async (_name, body, expected) => {
    const message = await send(
      fill({ ...body, allowed_mentions: { parse: ['roles'] } })
    )
    expectRoles(message.mention_roles, expected)
  })

  it('leaves out the @everyone role and roles of another guild', async () => {
    context.db
      .prepare('INSERT INTO roles (id, guild_id, name) VALUES (?, ?, ?)')
      .run(guild, guild, '@everyone')
    const otherGuild = seedGuild(context.db, token, '222222222222222223')
    const foreign = seedRole(context.db, otherGuild)

    const message = await send({ content: `<@&${guild}> <@&${foreign}>` })
    expect(message.mention_roles).toEqual([])
  })

  it('has no role mentions in a DM', async () => {
    const dm = await request('POST', '/api/v10/users/@me/channels', {
      recipient_id: HUMAN,
    })
    messagesPath = `/api/v10/channels/${(dm.json as { id: string }).id}/messages`
    const message = await send(fill({ content: '<@&{A}>' }))
    expect(message.mention_roles).toEqual([])
  })

  it('keeps all digits of role IDs sent as JSON integers', async () => {
    // discord.py serializes AllowedMentions(roles=[role]) this way.
    context.db
      .prepare('INSERT INTO roles (id, guild_id, name) VALUES (?, ?, ?)')
      .run(BIG_ID, guild, 'big')
    const body = `{"content":"<@&${BIG_ID}>","allowed_mentions":{"parse":[],"roles":[${BIG_ID}]}}`
    const form = new FormData()
    form.set('payload_json', body)

    const message = await send(body)
    expect(message.mention_roles).toEqual([BIG_ID])
    expect(await edit(message.id, body)).toEqual([BIG_ID])
    const multipart = await send(form)
    expect(multipart.mention_roles).toEqual([BIG_ID])
  })

  it('applies and validates allowed_mentions of a multipart send', async () => {
    /** Builds a multipart message with one file. */
    const form = (allowedMentions: object): FormData => {
      const data = new FormData()
      data.set(
        'payload_json',
        JSON.stringify(
          fill({
            content: '<@&{A}> <@&{B}>',
            allowed_mentions: allowedMentions,
          })
        )
      )
      data.set('files[0]', new File(['x'], 'x.txt', { type: 'text/plain' }))
      return data
    }

    const silent = await send(form({ parse: [] }))
    expectRoles(silent.mention_roles, [])
    const partial = await send(form({ roles: ['{A}'] }))
    expectRoles(partial.mention_roles, ['{A}'])
    const rejected = await request('POST', messagesPath, form({ parse: ['x'] }))
    expect(rejected).toMatchObject({ status: 400, json: { code: 50_035 } })
  })

  it.each<[unknown, object]>([
    [
      { parse: ['roles'], roles: ['{A}'] },
      {
        _errors: [
          {
            code: 'MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE',
            message:
              'parse:["roles"] and roles: [ids...] are mutually exclusive.',
          },
        ],
      },
    ],
    [
      { parse: ['x'] },
      {
        parse: {
          0: {
            _errors: [
              {
                code: 'ENUM_TYPE_COERCE',
                message: 'Value "x" is not a valid enum value.',
              },
            ],
          },
        },
      },
    ],
    // Not measured: other malformed values.
    [
      { parse: [null, true] },
      {
        parse: {
          1: {
            _errors: [
              {
                code: 'ENUM_TYPE_COERCE',
                message: 'Value "true" is not a valid enum value.',
              },
            ],
          },
        },
      },
    ],
    ['roles', { _errors: [badType] }],
    [{ parse: 'roles' }, { parse: { _errors: [badType] } }],
    [{ roles: '{A}' }, { roles: { _errors: [badType] } }],
    [{ roles: ['x'] }, { roles: { 0: { _errors: [badType] } } }],
  ])(
    'rejects %j on create and edit without changes',
    async (allowedMentions, errors) => {
      const message = await send({ content: 'before' })
      const body = fill({ content: 'after', allowed_mentions: allowedMentions })
      const expected = {
        status: 400,
        json: {
          code: 50_035,
          message: 'Invalid Form Body',
          errors: { allowed_mentions: errors },
        },
      }

      expect(await request('POST', messagesPath, body)).toEqual(expected)
      expect(
        await request('PATCH', `${messagesPath}/${message.id}`, body)
      ).toEqual(expected)
      const history = await request('GET', messagesPath)
      expect(history.json).toEqual([message])
    }
  )

  it('recomputes only for edits with content', async () => {
    const none = { parse: [] }
    const { id } = await send(
      fill({ content: '<@&{A}> <@&{B}>', allowed_mentions: none })
    )

    for (const [body, expected] of [
      [{ content: '<@&{A}> <@&{B}> 1', allowed_mentions: none }, []],
      [{ embeds: [{ title: '1' }] }, []],
      [{ content: '<@&{A}> <@&{B}> 2' }, ['{A}', '{B}']],
      [{ embeds: [{ title: '2' }] }, ['{A}', '{B}']],
      [{ allowed_mentions: none }, ['{A}', '{B}']],
      [{ content: 'no mention' }, []],
      [
        {
          content: '<@&{A}>',
          allowed_mentions: { parse: ['roles'], roles: [null] },
        },
        ['{A}'],
      ],
    ] satisfies [object, string[]][]) {
      expectRoles(await edit(id, fill(body)), expected)
    }
  })

  it('returns the stored result everywhere, even after the role is deleted', async () => {
    const { id } = await send(fill({ content: '<@&{A}>' }))
    const pin = await request('PUT', `/channels/${channel}/pins/${id}`)
    expect(pin.status).toBe(204)
    const removal = await request('DELETE', `/guilds/${guild}/roles/${roles.A}`)
    expect(removal.status).toBe(204)

    const message = expect.objectContaining({ id, mention_roles: [roles.A] })
    for (const [path, expected] of [
      [`${messagesPath}/${id}`, message],
      [messagesPath, [message]],
      [`${messagesPath}?around=${id}`, [message]],
      [`/channels/${channel}/pins`, [message]],
      [
        `${messagesPath}/pins`,
        expect.objectContaining({
          items: [expect.objectContaining({ message })],
        }),
      ],
      [`/_test/messages/${channel}`, { messages: [message] }],
    ] as [string, unknown][]) {
      const read = await request('GET', path)
      expect(read.json).toEqual(expected)
    }
  })

  it('keeps webhook, human and interaction messages empty', async () => {
    const body = fill({
      content: '<@&{A}>',
      allowed_mentions: { parse: ['roles'] },
    })
    const empty = { content: body.content, mention_roles: [] }
    const { webhookId, webhookToken } = seedWebhook(context.db, channel, guild)
    const webhookPath = `/webhooks/${webhookId}/${webhookToken}`
    const executed = await request('POST', `${webhookPath}?wait=true`, body)
    expect(executed.json).toMatchObject(empty)
    const { id } = executed.json as SentMessage
    const webhookEdit = await request(
      'PATCH',
      `${webhookPath}/messages/${id}`,
      body
    )
    expect(webhookEdit.json).toMatchObject(empty)

    const injected = await request(
      'POST',
      `/_test/channels/${channel}/messages`,
      { ...body, author: { id: HUMAN } }
    )
    expect(injected.json).toMatchObject(empty)

    // A bot can edit its interaction response through the channel route too.
    const { user_id: authorId } = context.db
      .prepare('SELECT user_id FROM bots WHERE token = ?')
      .get(token) as { user_id: string }
    const response = createMessage(
      context.db,
      {
        messageId: BIG_ID,
        channelId: channel,
        authorId,
        authorToken: 'interaction',
        content: body.content,
      },
      'http://localhost'
    )
    expect(response).toMatchObject(empty)
    expect(await edit(response.id, body)).toEqual([])
  })
})
