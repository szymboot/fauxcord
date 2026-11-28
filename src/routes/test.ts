/**
 * Test control API routing
 *
 * Implements the /_test/* test-only endpoints.
 */

import type { GatewayEventControls } from '../gateway/event-controls'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { createAuditLogResponseRoutes } from './audit-log-responses'
import { createTestVoiceStateRoutes } from './test-voice-states'
import { generateSnowflake } from '../snowflake'
import { decodeTestAttachments } from '../validators/attachment'
import {
  withMessageAttachments,
  cleanupAttachmentFiles,
} from '../services/attachments'
import { getRestPageHolds } from '../services/rest-page-holds'
import { validateRestPageHold } from '../validators/rest-page-hold'
import { getRestMemberReadHolds } from '../services/rest-member-read-holds'
import { validateRestMemberReadHold } from '../validators/rest-member-read-hold'
import { createAuditLogEntry } from '../services/audit-logs'
import {
  isAuditSnowflake,
  validateAuditLogFixture,
} from '../validators/audit-log'
import type { Database } from '../db'
import {
  validateModalSubmitRequest,
  validateTestInteraction,
} from '../validators/interaction'
import {
  setupTestEnvironment,
  deleteTestSetup,
  resetTestData,
  getTestMessages,
  createTestUser,
  prepareTestUserGlobalName,
  joinTestGuildMember,
  prepareMemberDateFixture,
  setMemberPremiumSince,
  injectTestMessage,
  editTestMessage,
  injectTestReaction,
  removeTestReaction,
  type TestReactionTargetError,
  createTestInteraction,
  SetupValidationError,
} from '../services/test-control'
import type {
  SetupRequest,
  TestInteractionRequest,
} from '../services/test-control'
import { createUserBoundToken } from '../services/oauth2'
import { validateTestOAuthToken } from '../validators/test-oauth-token'
import { getChannelWebhooks } from '../services/webhooks'
import {
  expireInteractionToken,
  getInteractionCallbackObservation,
} from '../services/interactions'
import {
  createTestComponentInteraction,
  type TestComponentInteractionRequest,
} from '../services/component-interactions'
import {
  submitTestModal,
  type ModalSubmitRequest,
} from '../services/modal-submissions'
import { injectPollVote } from '../services/polls'
import { DiscordErrorCode, discordError, validationError } from '../errors'
import { GUILD_LIMITS, validateGuildMemberUpdate } from '../validators/guild'
import {
  validateMemberDateFixture,
  validateMemberPremiumUpdate,
} from '../validators/member-dates'
import { validateTestUserGlobalName } from '../validators/test-user-global-name'
import { validateRestFault } from '../validators/rest-fault'
import { validateRestObservation } from '../validators/rest-observation'
import { getRestObservations } from '../services/rest-observations'
import { createClosedDmRoutes } from './test-closed-dms'
import { createInteractionCallbackDeadlineRoutes } from './test-interaction-callback-deadlines'
import { createDmChannelRoutes } from './test-dm-channels'
import { createTestInviteRoutes } from './test-invites'
import { validateTestJoinInviteCode } from '../validators/test-invite'
import { createTestGuildBotRoutes } from './test-guild-bot'
import { createTestRole, getGuildRoles } from '../services/guild-roles'
import { getGuild } from '../services/guilds'
import { validateTestRole } from '../validators/test-role'
import {
  validateTestReaction,
  validateTestReactionRemoval,
} from '../validators/test-reaction'
import { validateMessageCreate } from '../validators/message'
import {
  validateMessageStickers,
  unusableMessageStickersError,
} from '../validators/message-stickers'
import { requiredError, typeError } from '../validators/common'
import { parseJsonBody } from '../lib/route-helpers'
import {
  createRestFault,
  getRestFault,
  deleteRestFault,
  releaseRestFault,
} from '../services/rest-faults'

/**
 * Maps a human reaction target rejection to its Discord-style response.
 * @param c - Hono context
 * @param error - Rejection from the reaction target resolution
 * @returns JSON error response
 */
function testReactionTargetErrorResponse(
  c: Context,
  error: TestReactionTargetError
): Response {
  switch (error) {
    case 'UNKNOWN_CHANNEL': {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_CHANNEL, 'Unknown Channel', 404)
          .body,
        404
      )
    }
    case 'UNKNOWN_MESSAGE': {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_MESSAGE, 'Unknown Message', 404)
          .body,
        404
      )
    }
    case 'UNKNOWN_USER': {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
        404
      )
    }
    case 'UNKNOWN_MEMBER': {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member', 404)
          .body,
        404
      )
    }
    case 'BOT_USER': {
      return c.json({ message: 'User must not be a bot', code: 0 }, 400)
    }
    case 'UNSUPPORTED_SCOPE': {
      return c.json(
        {
          message: 'Reaction requires a guild text or announcement channel',
          code: 0,
        },
        400
      )
    }
  }
}

/**
 * Creates the test control API routes.
 * @param db - Database
 * @param baseUrl - Base URL (used for injected message attachment URL generation)
 * @param uploadPath - Directory used for fixture uploads and lifecycle cleanup
 * @param eventControls - Gateway test controls to clear on reset or setup deletion
 * @returns Hono router instance
 */
export function createTestRoutes(
  db: Database,
  baseUrl: string,
  uploadPath = '/data/uploads',
  eventControls?: Pick<GatewayEventControls, 'reset'>
): Hono {
  const app = new Hono()
  app.route('/', createAuditLogResponseRoutes(db))
  app.route('/', createTestVoiceStateRoutes(db))
  app.route('/', createClosedDmRoutes(db))
  app.route('/', createInteractionCallbackDeadlineRoutes(db))
  app.route('/', createDmChannelRoutes(db))
  app.route('/', createTestInviteRoutes(db))
  app.route('/', createTestGuildBotRoutes(db))

  app.post('/_test/guilds/:guildId/roles', async (c) => {
    const guildId = c.req.param('guildId')
    const parsed: unknown = await c.req.json().catch(() => undefined)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const payload = parsed as Record<string, unknown>
    const errors = validateTestRole(payload)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }
    if (!getGuild(db, guildId)) {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404).body,
        404
      )
    }
    if (getGuildRoles(db, guildId).length >= GUILD_LIMITS.ROLES_MAX) {
      return c.json(
        discordError(
          DiscordErrorCode.MAX_ROLES_REACHED,
          'Maximum number of guild roles reached (250)',
          400
        ).body,
        400
      )
    }
    const role = createTestRole(db, {
      guildId,
      roleId: generateSnowflake(),
      name: payload.name as string,
      managed: payload.managed === true,
    })
    return c.json(role, 201)
  })

  app.post('/_test/guilds/:guildId/audit-logs', async (c) => {
    const guildId = c.req.param('guildId')
    const payload = validateAuditLogFixture(
      await c.req.json<unknown>().catch(() => undefined)
    )
    if (!payload || guildId === '0' || !isAuditSnowflake(guildId)) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const result = createAuditLogEntry(db, guildId, payload)
    if (result === 'INVALID_INPUT')
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    if (result === 'CONFLICT')
      return c.json({ message: '409: Conflict', code: 0 }, 409)
    if (result === 'UNKNOWN_GUILD')
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404).body,
        404
      )
    if (result === 'UNKNOWN_USER')
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
        404
      )
    return result === 'UNKNOWN_CHANNEL'
      ? c.json(
          discordError(DiscordErrorCode.UNKNOWN_CHANNEL, 'Unknown Channel', 404)
            .body,
          404
        )
      : c.json(result, 201)
  })

  const pageHolds = getRestPageHolds(db)
  app.post('/_test/rest-page-holds', async (c) => {
    const payload = validateRestPageHold(
      await c.req.json<unknown>().catch(() => undefined)
    )
    if (!payload) return c.json({ message: '400: Bad Request', code: 0 }, 400)
    const result = pageHolds.create(payload)
    if (result === 'UNKNOWN_SCOPE')
      return c.json({ message: '404: Not Found', code: 0 }, 404)
    if (result === 'UNSUPPORTED_SCOPE')
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    return result === 'CONFLICT'
      ? c.json({ message: '409: Conflict', code: 0 }, 409)
      : c.json(result, 201)
  })

  app.get('/_test/rest-page-holds/:id', (c) => {
    c.header('Cache-Control', 'no-store')
    const status = pageHolds.get(c.req.param('id'))
    return status
      ? c.json(status)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.post('/_test/rest-page-holds/:id/release', (c) => {
    const status = pageHolds.release(c.req.param('id'))
    return status
      ? c.json(status)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.delete('/_test/rest-page-holds/:id', (c) => {
    return pageHolds.remove(c.req.param('id'))
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  const memberReadHolds = getRestMemberReadHolds(db)
  app.post('/_test/rest-member-read-holds', async (c) => {
    const payload = validateRestMemberReadHold(
      await c.req.json<unknown>().catch(() => undefined)
    )
    if (!payload) return c.json({ message: '400: Bad Request', code: 0 }, 400)
    const result = memberReadHolds.create(payload)
    if (result === 'UNKNOWN_SCOPE')
      return c.json({ message: '404: Not Found', code: 0 }, 404)
    return result === 'CONFLICT'
      ? c.json({ message: '409: Conflict', code: 0 }, 409)
      : c.json(result, 201)
  })

  app.get('/_test/rest-member-read-holds/:id', (c) => {
    c.header('Cache-Control', 'no-store')
    const status = memberReadHolds.get(c.req.param('id'))
    return status
      ? c.json(status)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.post('/_test/rest-member-read-holds/:id/release', (c) => {
    const status = memberReadHolds.release(c.req.param('id'))
    return status
      ? c.json(status)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.delete('/_test/rest-member-read-holds/:id', (c) => {
    return memberReadHolds.remove(c.req.param('id'))
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.post('/_test/rest-faults', async (c) => {
    const parsed: unknown = await c.req.json().catch(() => undefined)
    const payload = validateRestFault(parsed)
    if (!payload) return c.json({ message: '400: Bad Request', code: 0 }, 400)
    const result = createRestFault(db, payload)
    if (result === 'UNKNOWN_SCOPE')
      return c.json({ message: '404: Not Found', code: 0 }, 404)
    return result === 'CONFLICT'
      ? c.json({ message: '409: Conflict', code: 0 }, 409)
      : c.json(result, 201)
  })

  app.get('/_test/rest-faults/:id', (c) => {
    c.header('Cache-Control', 'no-store')
    const fault = getRestFault(db, c.req.param('id'))
    return fault
      ? c.json(fault)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.post('/_test/rest-faults/:id/release', (c) => {
    const fault = releaseRestFault(db, c.req.param('id'))
    return fault
      ? c.json(fault)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.delete('/_test/rest-faults/:id', (c) => {
    return deleteRestFault(db, c.req.param('id'))
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.post('/_test/rest-observations', async (c) => {
    const parsed: unknown = await c.req.json().catch(() => undefined)
    const payload = validateRestObservation(parsed)
    if (!payload) return c.json({ message: '400: Bad Request', code: 0 }, 400)
    const result = getRestObservations(db).create(payload)
    return result === 'UNKNOWN_SCOPE'
      ? c.json({ message: '404: Not Found', code: 0 }, 404)
      : c.json(result, 201)
  })

  app.get('/_test/rest-observations/:id', (c) => {
    c.header('Cache-Control', 'no-store')
    const observation = getRestObservations(db).get(c.req.param('id'))
    return observation
      ? c.json(observation)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  app.delete('/_test/rest-observations/:id', (c) => {
    return getRestObservations(db).remove(c.req.param('id'))
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // POST /_test/setup — Set up Bot, Guild, and Channel
  app.post('/_test/setup', async (c) => {
    const payload = await c.req.json<SetupRequest>()

    if (
      payload.user?.global_name !== undefined &&
      payload.user.global_name !== null &&
      typeof payload.user.global_name !== 'string'
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    try {
      const result = setupTestEnvironment(db, payload)
      return c.json(result, 201)
    } catch (err) {
      if (err instanceof Error && err.message === 'CONFLICT') {
        return c.json({ message: '409: Conflict', code: 0 }, 409)
      }
      if (
        err instanceof Error &&
        err.message === 'INVALID_GUILD_PREMIUM_TIER'
      ) {
        return c.json(
          {
            message: 'premium_tier must be an integer between 0 and 3',
            code: 0,
          },
          400
        )
      }
      if (err instanceof Error && err.message === 'INVALID_GUILD_ICON') {
        return c.json(
          { message: 'icon must be a non-empty hash string or null', code: 0 },
          400
        )
      }
      if (err instanceof Error && err.message === 'INVALID_GUILD_BOT_PRESENT') {
        return c.json(
          { message: 'bot_present must be a boolean', code: 0 },
          400
        )
      }
      if (err instanceof Error && err.message === 'INVALID_OWNER_ID') {
        return c.json(
          { message: 'owner_id must be a non-empty user ID', code: 0 },
          400
        )
      }
      if (err instanceof Error && err.message === 'UNKNOWN_USER') {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
          404
        )
      }
      if (err instanceof SetupValidationError) {
        return c.json(
          {
            message:
              err.message === 'INVALID_GUILD_AFK'
                ? 'Invalid guild AFK settings'
                : err.message === 'INVALID_CHANNEL_PARENT'
                  ? 'Invalid channel parent'
                  : 'Invalid voice channel settings',
            code: 0,
            errors: err.errors,
          },
          400
        )
      }
      if (err instanceof Error && err.message === 'INVALID_CHANNEL_TYPE') {
        return c.json(
          {
            message: 'Channel type must be a non-negative integer',
            code: 0,
          },
          400
        )
      }
      if (
        err instanceof Error &&
        err.message === 'INVALID_CHANNEL_TYPE_CHANGE'
      ) {
        return c.json(
          {
            message:
              'Channel type cannot change between voice-capable (2, 13) and other types',
            code: 0,
          },
          400
        )
      }
      if (
        err instanceof Error &&
        err.message === 'VOICE_CHANNEL_GUILD_CHANGE'
      ) {
        return c.json(
          {
            message: 'Voice-capable channels cannot move to another guild',
            code: 0,
          },
          400
        )
      }
      if (err instanceof Error && err.message === 'BOT_OWNER') {
        return c.json(
          { message: 'Guild owner must not be a bot', code: 0 },
          400
        )
      }
      throw err
    }
  })

  // DELETE /_test/setup/:token (:token is in "Bot xxx" format)
  app.delete('/_test/setup/*', (c) => {
    // Decode the path parameter manually (Bot tokens may contain spaces)
    const token = decodeURIComponent(c.req.path.replace('/_test/setup/', ''))
    if (!token) return c.json({ message: '404: Not Found', code: 0 }, 404)
    cleanupAttachmentFiles(db, uploadPath, { setupToken: token })
    const deleted = deleteTestSetup(db, token)
    if (deleted && token) eventControls?.reset(token)
    return deleted
      ? c.body(null, 204)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // POST /_test/users — Register a non-bot user for testing
  app.post('/_test/users', async (c) => {
    const payload = await c.req.json<{
      id?: string
      username?: string
      discriminator?: string
      global_name?: string | null
      avatar?: string | null
    }>()

    if (
      !payload.username ||
      (payload.global_name !== undefined &&
        payload.global_name !== null &&
        typeof payload.global_name !== 'string') ||
      (payload.avatar !== undefined &&
        payload.avatar !== null &&
        typeof payload.avatar !== 'string')
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    try {
      const result = createTestUser(db, {
        id: payload.id,
        username: payload.username,
        discriminator: payload.discriminator,
        global_name: payload.global_name,
        avatar: payload.avatar,
      })
      return c.json(result, 201)
    } catch (err) {
      if (err instanceof Error && err.message === 'CONFLICT') {
        return c.json({ message: '409: Conflict', code: 0 }, 409)
      }
      throw err
    }
  })

  // PATCH /_test/users/:userId — Prepare an existing human's global name silently
  app.patch('/_test/users/:userId', async (c) => {
    const parsed: unknown = await c.req.json().catch(() => undefined)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const payload = parsed as Record<string, unknown>
    const errors = validateTestUserGlobalName(payload)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }
    const result = prepareTestUserGlobalName(db, c.req.param('userId'), {
      global_name: payload.global_name as string | null | undefined,
    })
    if (result === 'UNKNOWN_USER') {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
        404
      )
    }
    return result === 'BOT_USER'
      ? c.json({ message: 'User must not be a bot', code: 0 }, 400)
      : c.json(result)
  })

  // POST /_test/oauth2/tokens — Issue a Bearer token bound to an existing user
  app.post('/_test/oauth2/tokens', async (c) => {
    const parsed: unknown = await c.req.json().catch(() => undefined)
    const validation = validateTestOAuthToken(parsed)
    if (!validation)
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    if (!validation.ok)
      return c.json(validationError(validation.errors).body, 400)
    return db
      .prepare('SELECT 1 FROM users WHERE id = ?')
      .get(validation.value.userId)
      ? c.json(createUserBoundToken(db, validation.value), 201)
      : c.json(
          discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
          404
        )
  })

  // POST /_test/guilds/:guildId/members/:userId — Join an existing non-bot user
  app.post('/_test/guilds/:guildId/members/:userId', async (c) => {
    const { guildId, userId } = c.req.param()
    const body = await c.req.text()
    let parsed: unknown
    try {
      parsed = body.trim() ? JSON.parse(body) : {}
    } catch {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const payload = parsed as Record<string, unknown>
    const errors = {
      ...validateGuildMemberUpdate(payload),
      ...validateTestJoinInviteCode(payload),
    }
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }

    const result = joinTestGuildMember(
      db,
      guildId,
      userId,
      typeof payload.nick === 'string' ? payload.nick : null,
      typeof payload.invite_code === 'string' ? payload.invite_code : undefined
    )
    switch (result) {
      case 'UNKNOWN_INVITE': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_INVITE, 'Unknown Invite', 404)
            .body,
          404
        )
      }
      case 'UNKNOWN_GUILD': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404)
            .body,
          404
        )
      }
      case 'UNKNOWN_USER': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
          404
        )
      }
      case 'BOT_USER': {
        return c.json({ message: 'User must not be a bot', code: 0 }, 400)
      }
      case 'CONFLICT': {
        return c.json({ message: '409: Conflict', code: 0 }, 409)
      }
      default: {
        return c.json(result, 201)
      }
    }
  })

  // PATCH /_test/guilds/:guildId/members/:userId — Prepare member dates silently
  app.patch('/_test/guilds/:guildId/members/:userId', async (c) => {
    const parsed: unknown = await c.req.json().catch(() => undefined)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const payload = parsed as Record<string, unknown>
    const errors = validateMemberDateFixture(payload)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }
    const { guildId, userId } = c.req.param()
    const result = prepareMemberDateFixture(db, guildId, userId, {
      joined_at: payload.joined_at as string | undefined,
      premium_since: payload.premium_since as string | null | undefined,
    })
    if (result === 'UNKNOWN_GUILD') {
      return c.json(
        discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404).body,
        404
      )
    }
    return result === 'UNKNOWN_MEMBER'
      ? c.json(
          discordError(DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member', 404)
            .body,
          404
        )
      : c.json(result)
  })

  // POST /_test/guilds/:guildId/members/:userId/premium — Live boost change
  app.post('/_test/guilds/:guildId/members/:userId/premium', async (c) => {
    const parsed: unknown = await c.req.json().catch(() => undefined)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const payload = parsed as Record<string, unknown>
    const errors = validateMemberPremiumUpdate(payload)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }
    const { guildId, userId } = c.req.param()
    const result = setMemberPremiumSince(
      db,
      guildId,
      userId,
      payload.premium_since as string | null
    )
    switch (result) {
      case 'UNKNOWN_GUILD': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404)
            .body,
          404
        )
      }
      case 'UNKNOWN_MEMBER': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member', 404)
            .body,
          404
        )
      }
      case 'BOT_MEMBER': {
        return c.json({ message: 'Bot members cannot boost', code: 0 }, 400)
      }
      default: {
        return c.json(result)
      }
    }
  })

  // POST /_test/reset — Reset test data (messages, etc.)
  app.post('/_test/reset', async (c) => {
    let token: string | undefined
    try {
      const body = await c.req.json<{ token?: string }>()
      token = body.token
    } catch {
      // Reset everything when no body is provided
    }

    cleanupAttachmentFiles(db, uploadPath, { token })
    resetTestData(db, token)
    // After the data reset, so recovered guild outages snapshot reset state.
    eventControls?.reset(token)
    return c.body(null, 204)
  })

  // GET /_test/messages/:channelId — List a channel's messages for testing
  app.get('/_test/messages/:channelId', (c) => {
    const { channelId } = c.req.param()
    const messages = getTestMessages(db, channelId)
    return c.json({ messages })
  })

  // GET /_test/webhooks/:channelId — List a channel's webhooks for testing
  app.get('/_test/webhooks/:channelId', (c) => {
    const { channelId } = c.req.param()
    const webhooks = getChannelWebhooks(db, channelId)
    return c.json({ webhooks })
  })

  // POST /_test/channels/:channelId/messages — Inject a message authored by
  // a pre-registered user (see POST /_test/users)
  app.post('/_test/channels/:channelId/messages', async (c) => {
    const { channelId } = c.req.param()
    const parsed: unknown = await c.req.json().catch(() => undefined)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const payload = parsed as {
      id?: string
      content?: string
      sticker_ids?: string[] | null
      sticker_items?: unknown
      author?: { id?: string }
      remove_after_create?: boolean
      attachments?: unknown
    }

    const files = decodeTestAttachments(payload.attachments)
    if (
      files === null ||
      (payload.content !== undefined && typeof payload.content !== 'string') ||
      typeof payload.author?.id !== 'string' ||
      payload.author.id.length === 0 ||
      (payload.id !== undefined &&
        (typeof payload.id !== 'string' || !/^\d{1,20}$/.test(payload.id))) ||
      (payload.remove_after_create !== undefined &&
        typeof payload.remove_after_create !== 'boolean')
    ) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    const errors = {
      ...validateMessageCreate({ content: payload.content }),
      ...validateMessageStickers({
        sticker_ids: payload.sticker_ids,
        sticker_items: payload.sticker_items,
      }),
    }
    if (Object.keys(errors).length > 0)
      return c.json(validationError(errors).body, 400)
    if (!payload.content && files.length === 0 && !payload.sticker_ids?.length)
      return c.json({ message: '400: Bad Request', code: 0 }, 400)

    const authorId = payload.author.id
    const messageId = payload.id ?? generateSnowflake()
    const result = await withMessageAttachments(
      db,
      uploadPath,
      channelId,
      messageId,
      '',
      files,
      (persist) =>
        injectTestMessage(
          db,
          channelId,
          {
            id: messageId,
            content: payload.content,
            sticker_ids: payload.sticker_ids,
            author: { id: authorId },
            remove_after_create: payload.remove_after_create,
          },
          baseUrl,
          persist
        )
    )

    if (result === 'CONFLICT')
      return c.json({ message: '409: Conflict', code: 0 }, 409)
    if (result === 'INVALID_STICKERS')
      return c.json(validationError(unusableMessageStickersError()).body, 400)
    if (result === 'NOT_RECIPIENT')
      return c.json(
        discordError(DiscordErrorCode.MISSING_ACCESS, 'Missing Access', 403)
          .body,
        403
      )
    return result === 'UNKNOWN_CHANNEL' || result === 'UNKNOWN_USER'
      ? c.json({ message: '404: Not Found', code: 0 }, 404)
      : c.json(result, 201)
  })

  // PATCH /_test/channels/:channelId/messages/:messageId — Edit human content
  app.patch('/_test/channels/:channelId/messages/:messageId', async (c) => {
    const { channelId, messageId } = c.req.param()
    const payload = await parseJsonBody(c)
    if (typeof payload.content !== 'string') {
      return c.json(
        validationError({
          content: {
            _errors: [
              payload.content === undefined
                ? requiredError()
                : typeError('string'),
            ],
          },
        }).body,
        400
      )
    }
    const errors = validateMessageCreate({ content: payload.content })
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }

    const result = editTestMessage(
      db,
      channelId,
      messageId,
      payload.content,
      baseUrl
    )
    switch (result) {
      case 'UNKNOWN_CHANNEL': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_CHANNEL, 'Unknown Channel', 404)
            .body,
          404
        )
      }
      case 'UNKNOWN_MESSAGE': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_MESSAGE, 'Unknown Message', 404)
            .body,
          404
        )
      }
      case 'BOT_AUTHOR': {
        return c.json(
          { message: 'Message author must be a non-bot user', code: 0 },
          400
        )
      }
      default: {
        return c.json(result)
      }
    }
  })

  // POST /_test/channels/:channelId/messages/:messageId/reactions — Human add
  app.post(
    '/_test/channels/:channelId/messages/:messageId/reactions',
    async (c) => {
      const { channelId, messageId } = c.req.param()
      const payload = await parseJsonBody(c)
      const errors = validateTestReaction(payload)
      if (Object.keys(errors).length > 0) {
        return c.json(validationError(errors).body, 400)
      }
      // The validator above guarantees the field types.
      const burst = payload.burst === true
      const result = injectTestReaction(
        db,
        channelId,
        messageId,
        payload.user_id as string,
        payload.emoji as string,
        {
          burst,
          burstColors: burst
            ? ((payload.burst_colors as string[] | undefined) ?? [])
            : [],
        }
      )
      if (result === 'OK') return c.body(null, 204)
      if (result === 'UNKNOWN_EMOJI') {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_EMOJI, 'Unknown Emoji', 400)
            .body,
          400
        )
      }
      return result === 'WRITE_FAILED'
        ? c.json({ message: 'Internal Server Error', code: 0 }, 500)
        : testReactionTargetErrorResponse(c, result)
    }
  )

  // DELETE /_test/channels/:channelId/messages/:messageId/reactions — Human removal
  app.delete(
    '/_test/channels/:channelId/messages/:messageId/reactions',
    async (c) => {
      const { channelId, messageId } = c.req.param()
      const payload = await parseJsonBody(c)
      const errors = validateTestReactionRemoval(payload)
      if (Object.keys(errors).length > 0) {
        return c.json(validationError(errors).body, 400)
      }
      // The validator above guarantees the field types.
      const result = removeTestReaction(
        db,
        channelId,
        messageId,
        payload.user_id as string,
        payload.emoji as string,
        payload.burst === true
      )
      return result === 'OK'
        ? c.body(null, 204)
        : testReactionTargetErrorResponse(c, result)
    }
  )

  // GET /_test/interactions/:interactionId/callback — Read accepted callback state.
  app.get('/_test/interactions/:interactionId/callback', (c) => {
    const applicationId = c.req.query('application_id')
    const token = c.req.header('X-Interaction-Token')
    if (!applicationId || !token) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const observation = getInteractionCallbackObservation(
      db,
      c.req.param('interactionId'),
      applicationId,
      token
    )
    c.header('Cache-Control', 'no-store')
    return observation
      ? c.json(observation)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // POST /_test/interactions — Simulate an interaction against a registered
  // command (or, with `type: 3`, a button on a bot message), without a real
  // Discord client.
  app.post('/_test/interactions', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null)
    const errors = validateTestInteraction(raw)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }
    const result =
      (raw as { type?: unknown }).type === 3
        ? createTestComponentInteraction(
            db,
            raw as TestComponentInteractionRequest,
            baseUrl
          )
        : createTestInteraction(db, raw as TestInteractionRequest)
    if (result.ok) return c.json(result.interaction, 201)
    switch (result.reason) {
      case 'missing_permissions': {
        return c.json(
          discordError(
            DiscordErrorCode.MISSING_PERMISSIONS,
            'Missing Permissions',
            403
          ).body,
          403
        )
      }
      case 'unknown_message': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_MESSAGE, 'Unknown Message', 404)
            .body,
          404
        )
      }
      case 'unknown_member': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member', 404)
            .body,
          404
        )
      }
      case 'foreign_message': {
        return c.json(
          validationError({
            message_id: {
              _errors: [
                {
                  code: 'BASE_TYPE_BAD_VALUE',
                  message: 'Message was not sent by this application.',
                },
              ],
            },
          }).body,
          400
        )
      }
      case 'unknown_component':
      case 'link_button':
      case 'disabled_component': {
        const messages = {
          unknown_component: 'Message has no button with this custom_id.',
          link_button: 'Link buttons cannot be clicked.',
          disabled_component: 'Disabled buttons cannot be clicked.',
        }
        return c.json(
          validationError({
            custom_id: {
              _errors: [
                {
                  code: 'BASE_TYPE_BAD_VALUE',
                  message: messages[result.reason],
                },
              ],
            },
          }).body,
          400
        )
      }
      case 'unknown_user': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
          404
        )
      }
      case 'unknown_guild': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404)
            .body,
          404
        )
      }
      case 'unknown_channel': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_CHANNEL, 'Unknown Channel', 404)
            .body,
          404
        )
      }
      default: {
        return c.json({ message: '404: Not Found', code: 0 }, 404)
      }
    }
  })

  // POST /_test/interactions/:interactionId/modal-submit — Submit the modal
  // the bot showed for an interaction, as a new MODAL_SUBMIT interaction.
  app.post('/_test/interactions/:interactionId/modal-submit', async (c) => {
    const token = c.req.header('X-Interaction-Token')
    const raw: unknown = await c.req.json().catch(() => null)
    const applicationId =
      typeof raw === 'object' && raw !== null
        ? (raw as { application_id?: unknown }).application_id
        : undefined
    if (typeof applicationId !== 'string' || !applicationId || !token) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const errors = validateModalSubmitRequest(raw)
    if (Object.keys(errors).length > 0) {
      return c.json(validationError(errors).body, 400)
    }
    const result = submitTestModal(
      db,
      c.req.param('interactionId'),
      applicationId,
      token,
      raw as ModalSubmitRequest
    )
    c.header('Cache-Control', 'no-store')
    if (result.ok) return c.json(result.interaction, 201)
    switch (result.reason) {
      case 'invalid': {
        return c.json(validationError(result.errors).body, 400)
      }
      case 'unknown_guild': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_GUILD, 'Unknown Guild', 404)
            .body,
          404
        )
      }
      case 'unknown_channel': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_CHANNEL, 'Unknown Channel', 404)
            .body,
          404
        )
      }
      case 'unknown_member': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_MEMBER, 'Unknown Member', 404)
            .body,
          404
        )
      }
      case 'unknown_user': {
        return c.json(
          discordError(DiscordErrorCode.UNKNOWN_USER, 'Unknown User', 404).body,
          404
        )
      }
      default: {
        return c.json({ message: '404: Not Found', code: 0 }, 404)
      }
    }
  })

  // POST /_test/interactions/:interactionId/expire-token — Expire the token of
  // an interaction immediately, as if its 15 minutes had passed.
  app.post('/_test/interactions/:interactionId/expire-token', async (c) => {
    const token = c.req.header('X-Interaction-Token')
    const raw: unknown = await c.req.json().catch(() => null)
    const applicationId =
      typeof raw === 'object' && raw !== null
        ? (raw as { application_id?: unknown }).application_id
        : undefined
    if (typeof applicationId !== 'string' || !applicationId || !token) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }
    const result = expireInteractionToken(
      db,
      c.req.param('interactionId'),
      applicationId,
      token
    )
    c.header('Cache-Control', 'no-store')
    return result
      ? c.json(result)
      : c.json({ message: '404: Not Found', code: 0 }, 404)
  })

  // POST /_test/polls/:messageId/votes — Inject a poll vote for testing
  app.post('/_test/polls/:messageId/votes', async (c) => {
    const { messageId } = c.req.param()
    const payload = await c.req.json<{
      answer_id?: number
      user_id?: string
    }>()

    if (payload.answer_id === undefined || !payload.user_id) {
      return c.json({ message: '400: Bad Request', code: 0 }, 400)
    }

    const result = injectPollVote(
      db,
      messageId,
      payload.answer_id,
      payload.user_id
    )
    return result === 'UNKNOWN_MESSAGE' || result === 'UNKNOWN_ANSWER'
      ? c.json({ message: '404: Not Found', code: 0 }, 404)
      : c.body(null, 204)
  })

  return app
}
