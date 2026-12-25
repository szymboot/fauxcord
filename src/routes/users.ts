/**
 * Users API routing
 *
 * Implements the /users/* and /applications/* endpoints.
 */

import { Hono, type Context } from 'hono'
import type { Database } from '../db'
import { DiscordErrorCode, discordError, validationError } from '../errors'
import {
  getBotUser,
  getOAuth2CurrentUser,
  getUser,
  getApplication,
  updateBotUser,
} from '../services/users'
import { getBotGuilds, removeGuildFromBot } from '../services/guilds'
import type { GatewayEventControls } from '../gateway/event-controls'
import {
  getOrCreateDmChannel,
  createGroupDmChannel,
} from '../services/channels'
import { validateCurrentUserUpdate } from '../validators/user'
import { requiredError } from '../validators/common'
import { parseJsonBody } from '../lib/route-helpers'
import type { AppEnv } from '../middleware/auth'
import { listEntitlements } from '../services/applications'
import { formatStoredTimestamp } from '../timestamp'

const BROAD_OAUTH2_SCOPES = new Set([
  'activities.invites.write',
  'activities.read',
  'activities.write',
  'applications.builds.read',
  'applications.builds.upload',
  'applications.commands',
  'applications.commands.permissions.update',
  'applications.commands.update',
  'applications.entitlements',
  'applications.store.update',
  'bot',
  'connections',
  'dm_channels.read',
  'email',
  'gdm.join',
  'guilds',
  'guilds.join',
  'guilds.members.read',
  'identify',
  'messages.read',
  'openid',
  'relationships.read',
  'role_connections.write',
  'rpc',
  'rpc.activities.write',
  'rpc.notifications.read',
  'rpc.screenshare.read',
  'rpc.screenshare.write',
  'rpc.video.read',
  'rpc.video.write',
  'rpc.voice.read',
  'rpc.voice.write',
  'voice',
  'webhook.incoming',
])

function hasOAuthScope(scope: string, allowed: ReadonlySet<string>): boolean {
  return scope.split(' ').some((item) => allowed.has(item))
}

/** Ensures a Bearer token can only operate on its own OAuth2 application. */
function requireOAuthApplicationAccess(
  c: Context<AppEnv>,
  db: Database,
  applicationId: string,
  requiredScopes: ReadonlySet<string>
): Response | undefined {
  const accessToken = c.get('accessToken')
  if (!accessToken?.user_id) {
    return c.json({ message: '401: Unauthorized', code: 0 }, 401)
  }
  if (!hasOAuthScope(accessToken.scope, requiredScopes)) {
    return c.json({ message: '403: Forbidden', code: 50_001 }, 403)
  }
  const application = db
    .prepare('SELECT 1 FROM applications WHERE id = ?')
    .get(applicationId)
  if (!application) {
    return c.json(discordError(10_002, 'Unknown Application', 404).body, 404)
  }
  return accessToken.client_id === applicationId
    ? undefined
    : c.json({ message: '403: Forbidden', code: 50_001 }, 403)
}

/**
 * Answers `GET /users/@me` (also reached as `/users/%40me`). A bot token gets
 * its bot user. An OAuth2 user access token with the `identify` scope gets the
 * token's user; a token without a user (client credentials) or whose user no
 * longer exists gets `401`, and one without `identify` gets `403` / `50001`,
 * like the other Bearer scope checks of this router.
 * @param c - Request context
 * @param db - Database
 * @returns The current user response
 */
function respondCurrentUser(c: Context<AppEnv>, db: Database): Response {
  const bot = c.get('bot')
  if (bot) {
    const user = getBotUser(db, bot.token)
    return user
      ? c.json(user)
      : c.json({ message: '401: Unauthorized', code: 0 }, 401)
  }

  const accessToken = c.get('accessToken')
  const scopes = accessToken?.scope.split(' ') ?? []
  const user = accessToken?.user_id
    ? getOAuth2CurrentUser(db, accessToken.user_id, scopes)
    : null
  if (!user) {
    return c.json({ message: '401: Unauthorized', code: 0 }, 401)
  }
  return scopes.includes('identify')
    ? c.json(user)
    : c.json({ message: '403: Forbidden', code: 50_001 }, 403)
}

/**
 * Creates the Users API routes.
 * @param db - Database
 * @param eventControls - Gateway test controls cleared when the bot leaves
 * @returns Hono router instance
 */
export function createUserRoutes(
  db: Database,
  eventControls?: Pick<GatewayEventControls, 'deleteGuild'>
): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  // GET /users/@me — Retrieve the bot user or the OAuth2 token's user
  app.get('/users/@me', (c) => respondCurrentUser(c, db))

  // PATCH /users/@me — Update the authenticated bot user's profile
  app.patch('/users/@me', async (c) => {
    const bot = c.get('bot')
    if (!bot) {
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    }

    // Tolerate an empty/invalid/non-object JSON body (including a literal
    // `null` or an array, both of which parse without error): treat it as an
    // empty (no-op) update rather than dereferencing a non-object.
    const parsed: unknown = await c.req.json().catch(() => ({}))
    const body: Record<string, unknown> =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}

    const errors = validateCurrentUserUpdate(body)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }

    const user = updateBotUser(db, bot.token, body)
    return user
      ? c.json(user)
      : c.json({ message: '401: Unauthorized', code: 0 }, 401)
  })

  // GET /users/:userId — Retrieve the specified user's information
  // Some libraries such as discord.js percent-encode @ and send %40me,
  // so a parameter value of "@me" (already decoded) is also treated as @me
  app.get('/users/:userId', (c) => {
    // Hono auto-decodes path parameters, so %40me has already been converted to @me
    // Calling decodeURIComponent again would double-decode (e.g. %25me → %me) and throw an exception
    const userId = c.req.param('userId')

    if (userId === '@me') return respondCurrentUser(c, db)

    const user = getUser(db, userId)
    if (!user) {
      const err = discordError(
        DiscordErrorCode.UNKNOWN_USER,
        'Unknown User',
        404
      )
      return c.json(err.body, 404)
    }
    return c.json(user)
  })

  // GET /users/@me/guilds — List the guilds the bot has joined
  app.get('/users/@me/guilds', (c) => {
    const bot = c.get('bot')
    if (!bot) {
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    }

    const guilds = getBotGuilds(db, bot.token)
    return c.json(guilds)
  })

  app.get('/users/@me/applications/:applicationId/entitlements', (c) => {
    const applicationId = c.req.param('applicationId')
    const denied = requireOAuthApplicationAccess(
      c,
      db,
      applicationId,
      BROAD_OAUTH2_SCOPES
    )
    if (denied) return denied
    const accessToken = c.get('accessToken')
    return accessToken?.user_id
      ? c.json(
          listEntitlements(db, applicationId, {
            userId: accessToken.user_id,
            excludeDeleted: true,
          })
        )
      : c.json({ message: '401: Unauthorized', code: 0 }, 401)
  })

  app.get('/users/@me/applications/:applicationId/role-connection', (c) => {
    const applicationId = c.req.param('applicationId')
    const denied = requireOAuthApplicationAccess(
      c,
      db,
      applicationId,
      new Set(['role_connections.write'])
    )
    if (denied) return denied
    const accessToken = c.get('accessToken')
    if (!accessToken?.user_id)
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    const row = db
      .prepare(
        'SELECT platform_name, platform_username, metadata FROM user_application_role_connections WHERE application_id = ? AND user_id = ?'
      )
      .get(applicationId, accessToken.user_id) as
      | {
          platform_name: string | null
          platform_username: string | null
          metadata: string
        }
      | undefined
    return c.json(
      row
        ? {
            platform_name: row.platform_name ?? '',
            platform_username: row.platform_username,
            metadata: JSON.parse(row.metadata),
          }
        : { platform_name: '', platform_username: null, metadata: {} }
    )
  })

  app.put(
    '/users/@me/applications/:applicationId/role-connection',
    async (c) => {
      const applicationId = c.req.param('applicationId')
      const denied = requireOAuthApplicationAccess(
        c,
        db,
        applicationId,
        new Set(['role_connections.write'])
      )
      if (denied) return denied
      const accessToken = c.get('accessToken')
      if (!accessToken?.user_id)
        return c.json({ message: '401: Unauthorized', code: 0 }, 401)
      const body = await c.req
        .json<{
          platform_name?: string
          platform_username?: string | null
          metadata?: Record<string, string>
        }>()
        .catch(
          (): {
            platform_name?: string
            platform_username?: string | null
            metadata?: Record<string, string>
          } => ({})
        )
      db.prepare(
        `INSERT INTO user_application_role_connections (application_id, user_id, platform_name, platform_username, metadata) VALUES (?, ?, ?, ?, ?) ON CONFLICT(application_id, user_id) DO UPDATE SET platform_name = excluded.platform_name, platform_username = excluded.platform_username, metadata = excluded.metadata, updated_at = datetime('now')`
      ).run(
        applicationId,
        accessToken.user_id,
        body.platform_name ?? '',
        body.platform_username ?? null,
        JSON.stringify(body.metadata ?? {})
      )
      return c.json({
        platform_name: body.platform_name ?? '',
        platform_username: body.platform_username ?? null,
        metadata: body.metadata ?? {},
      })
    }
  )

  app.delete('/users/@me/applications/:applicationId/role-connection', (c) => {
    const applicationId = c.req.param('applicationId')
    const denied = requireOAuthApplicationAccess(
      c,
      db,
      applicationId,
      new Set(['role_connections.write'])
    )
    if (denied) return denied
    const accessToken = c.get('accessToken')
    if (!accessToken?.user_id)
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    db.prepare(
      'DELETE FROM user_application_role_connections WHERE application_id = ? AND user_id = ?'
    ).run(applicationId, accessToken.user_id)
    return c.body(null, 204)
  })

  app.get('/users/@me/connections', (c) => {
    const accessToken = c.get('accessToken')
    if (!accessToken && !c.get('bot'))
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    return accessToken &&
      !hasOAuthScope(accessToken.scope, new Set(['connections']))
      ? c.json({ message: '403: Forbidden', code: 50_001 }, 403)
      : c.json([])
  })

  app.delete('/users/@me/guilds/:guildId', (c) => {
    const bot = c.get('bot')
    if (!bot) return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    const guildId = c.req.param('guildId')
    const guild = db
      .prepare('SELECT bot_token, bot_present FROM guilds WHERE id = ?')
      .get(guildId) as { bot_token: string; bot_present: number } | undefined
    // A bot can only leave a guild it is in; Discord answers Unknown Guild,
    // also when it already left.
    if (guild?.bot_token !== bot.token || guild.bot_present !== 1)
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404).body,
        404
      )
    // Detaches the bot, sending GUILD_MEMBER_REMOVE and GUILD_DELETE; the
    // guild and its fixtures survive.
    removeGuildFromBot(db, guildId, 'leave')
    eventControls?.deleteGuild(guildId)
    return c.body(null, 204)
  })

  app.get('/users/@me/guilds/:guildId/member', (c) => {
    const accessToken = c.get('accessToken')
    if (
      !accessToken?.user_id ||
      !accessToken.scope.split(' ').includes('guilds.members.read')
    )
      return c.json({ message: '403: Forbidden', code: 50_001 }, 403)
    const row = db
      .prepare(
        'SELECT guild_members.*, users.id, users.username, users.discriminator, users.avatar, users.bot, users.global_name FROM guild_members JOIN users ON users.id = guild_members.user_id WHERE guild_id = ? AND user_id = ?'
      )
      .get(c.req.param('guildId'), accessToken.user_id) as
      | {
          nick: string | null
          joined_at: string
          mute: number
          deaf: number
          flags: number
          id: string
          username: string
          discriminator: string
          avatar: string | null
          bot: number
          global_name: string | null
          communication_disabled_until: string | null
          premium_since: string | null
        }
      | undefined
    return row
      ? c.json({
          avatar: null,
          avatar_decoration_data: null,
          banner: null,
          communication_disabled_until: row.communication_disabled_until,
          flags: row.flags,
          joined_at: formatStoredTimestamp(row.joined_at),
          nick: row.nick,
          pending: false,
          premium_since: row.premium_since,
          roles: [],
          collectibles: null,
          user: {
            id: row.id,
            username: row.username,
            discriminator: row.discriminator,
            avatar: row.avatar,
            bot: row.bot === 1,
            public_flags: 0,
            flags: 0,
            global_name: row.global_name,
            primary_guild: null,
          },
          mute: row.mute === 1,
          deaf: row.deaf === 1,
          permissions: '0',
        })
      : c.json(
          discordError(DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member', 404)
            .body,
          404
        )
  })

  // POST /users/@me/channels — Create a DM or group-DM channel
  app.post('/users/@me/channels', async (c) => {
    const bot = c.get('bot')
    if (!bot) {
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    }

    const payload = (await parseJsonBody(c)) as {
      recipient_id?: unknown
      access_tokens?: unknown
    }

    if (
      Array.isArray(payload.access_tokens) &&
      payload.access_tokens.length > 0
    ) {
      const channel = createGroupDmChannel(db, bot.user_id)
      return c.json(channel)
    }

    if (typeof payload.recipient_id === 'string') {
      const recipient = db
        .prepare('SELECT id FROM users WHERE id = ?')
        .get(payload.recipient_id)
      if (!recipient) {
        const err = discordError(
          DiscordErrorCode.UNKNOWN_USER,
          'Unknown User',
          404
        )
        return c.json(err.body, 404)
      }
      const channel = getOrCreateDmChannel(
        db,
        bot.user_id,
        payload.recipient_id
      )
      return c.json(channel)
    }

    return c.json(
      validationError({
        recipient_id: { _errors: [requiredError()] },
      }).body,
      400
    )
  })

  // GET /applications/@me — Retrieve application information
  app.get('/applications/@me', (c) => {
    const bot = c.get('bot')
    if (!bot) {
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    }

    const app_ = getApplication(db, bot.token)
    return app_
      ? c.json(app_)
      : c.json({ message: '401: Unauthorized', code: 0 }, 401)
  })

  // GET /oauth2/applications/@me — Retrieve application information (Discord.Net-compatible alias)
  // Get Current Bot Application Information (legacy endpoint).
  // Libraries such as Discord.Net call this at login,
  // so it is implemented as an alias that returns the same response as /applications/@me
  app.get('/oauth2/applications/@me', (c) => {
    const bot = c.get('bot')
    if (!bot) {
      return c.json({ message: '401: Unauthorized', code: 0 }, 401)
    }

    const app_ = getApplication(db, bot.token)
    return app_
      ? c.json(app_)
      : c.json({ message: '401: Unauthorized', code: 0 }, 401)
  })

  return app
}
