/**
 * Guild validation
 *
 * Provides validation conforming to Discord API v10 Guild limits.
 */

import {
  maxLengthError,
  requiredError,
  typeError,
  type FieldError,
  type ValidationErrors,
} from './common'

/** Guild limit values */
export const GUILD_LIMITS = {
  NAME_MIN: 2,
  NAME_MAX: 100,
  CHANNELS_MAX: 500,
  ROLES_MAX: 250,
  WEBHOOKS_PER_CHANNEL_MAX: 15,
  WEBHOOKS_TOTAL_MAX: 1000,
  /** Accepted `afk_timeout` values in seconds. */
  AFK_TIMEOUTS: [60, 300, 900, 1800, 3600],
} as const

/**
 * Validates guild AFK settings. `afk_timeout` must be one of 60, 300, 900,
 * 1800 or 3600 seconds; `afk_channel_id`, when not null, must be a string
 * accepted by `isAfkChannel` (a voice channel in the same guild).
 * @param payload - Untrusted AFK fields
 * @param payload.afk_channel_id - Candidate AFK channel ID or null
 * @param payload.afk_timeout - Candidate AFK timeout in seconds
 * @param isAfkChannel - Checks whether a channel ID is a valid AFK channel
 * @returns Validation error map (empty when valid)
 */
export function validateGuildAfk(
  payload: { afk_channel_id?: unknown; afk_timeout?: unknown },
  isAfkChannel: (channelId: string) => boolean
): ValidationErrors {
  const invalidTimeout =
    payload.afk_timeout !== undefined &&
    GUILD_LIMITS.AFK_TIMEOUTS.every((value) => value !== payload.afk_timeout)
  const invalidChannel =
    payload.afk_channel_id !== undefined &&
    payload.afk_channel_id !== null &&
    (typeof payload.afk_channel_id !== 'string' ||
      !isAfkChannel(payload.afk_channel_id))
  return {
    ...(invalidTimeout && {
      afk_timeout: {
        _errors: [
          {
            code: 'BASE_TYPE_CHOICES',
            message: `Value must be one of (${GUILD_LIMITS.AFK_TIMEOUTS.join(', ')}).`,
          },
        ],
      },
    }),
    ...(invalidChannel && {
      afk_channel_id: {
        _errors: [
          {
            code: 'CHANNEL_TYPE_INVALID',
            message: 'Must be a voice channel in this guild.',
          },
        ],
      },
    }),
  }
}

/** Channel creation request type */
export interface ChannelCreatePayload {
  name: string
  type?: number
  topic?: string | null
  nsfw?: boolean
  parent_id?: unknown
  position?: number | null
  /** Validated by validatePermissionOverwrites. */
  permission_overwrites?: unknown
  /** Voice/stage settings; validated by validateVoiceChannelSettings. */
  bitrate?: unknown
  user_limit?: unknown
  rtc_region?: unknown
  video_quality_mode?: unknown
}

/** Role creation request type */
export interface RoleCreatePayload {
  name?: string
  permissions?: string
  color?: number
  hoist?: boolean
  mentionable?: boolean
}

/**
 * Validates a Guild name.
 * @param name - Guild name
 * @returns Validation error map
 */
export function validateGuildName(name: unknown): ValidationErrors {
  const errors: ValidationErrors = {}

  if (typeof name !== 'string') {
    errors.name = { _errors: [typeError('string')] }
    return errors
  }

  if (
    name.length < GUILD_LIMITS.NAME_MIN ||
    name.length > GUILD_LIMITS.NAME_MAX
  ) {
    errors.name = {
      _errors: [
        {
          code: 'BASE_TYPE_BAD_LENGTH',
          message: `Must be between ${GUILD_LIMITS.NAME_MIN} and ${GUILD_LIMITS.NAME_MAX} in length.`,
        },
      ],
    }
  }

  return errors
}

/**
 * Validates a channel creation payload.
 * @param payload - Payload to validate
 * @returns Validation error map
 */
export function validateChannelCreate(
  payload: ChannelCreatePayload
): ValidationErrors {
  const errors: ValidationErrors = {}

  if (!payload.name || payload.name.length === 0) {
    errors.name = {
      _errors: [
        { code: 'BASE_TYPE_REQUIRED', message: 'This field is required.' },
      ],
    }
  } else if (payload.name.length > GUILD_LIMITS.NAME_MAX) {
    errors.name = { _errors: [maxLengthError(GUILD_LIMITS.NAME_MAX)] }
  }

  return errors
}

/** Role update request type */
export interface RoleUpdatePayload {
  name?: string
  permissions?: string
  color?: number
  hoist?: boolean
  mentionable?: boolean
}

/**
 * Validates a role creation payload: `name` length, `color` range, and
 * `permissions` numeric format.
 * @param payload - Payload to validate
 * @returns Validation error map (empty when valid)
 */
export function validateRoleCreate(
  payload: RoleCreatePayload
): ValidationErrors {
  const errors: ValidationErrors = {}

  if (payload.name !== undefined) {
    if (typeof payload.name !== 'string') {
      errors.name = { _errors: [typeError('string')] }
    } else if (payload.name.length > GUILD_LIMITS.NAME_MAX) {
      errors.name = { _errors: [maxLengthError(GUILD_LIMITS.NAME_MAX)] }
    }
  }

  if (
    payload.color !== undefined &&
    (!Number.isSafeInteger(payload.color) ||
      payload.color < 0 ||
      payload.color > 0xff_ff_ff)
  ) {
    errors.color = {
      _errors: [
        {
          code: 'NUMBER_TYPE_MAX',
          message: 'Must be an integer between 0 and 16777215.',
        },
      ],
    }
  }

  if (payload.permissions !== undefined && !/^\d+$/.test(payload.permissions)) {
    errors.permissions = {
      _errors: [
        {
          code: 'BASE_TYPE_BAD_TYPE',
          message: 'Value must be a numeric string.',
        },
      ],
    }
  }

  return errors
}

/**
 * Validates a role update payload. Uses the same rules as role creation.
 * @param payload - Payload to validate
 * @returns Validation error map (empty when valid)
 */
export function validateRoleUpdate(
  payload: RoleUpdatePayload
): ValidationErrors {
  return validateRoleCreate(payload)
}

/** Maximum guild member nickname length (Discord's limit) */
const NICK_MAX = 32

/** Discord permits timeout deadlines up to 28 days in the future. */
const TIMEOUT_MAX_MS = 28 * 24 * 60 * 60 * 1000

/** ISO 8601 datetimes must include a timezone and a valid time of day. */
const TIMEOUT_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

/**
 * Validates a nullable timeout deadline, including calendar dates and duration.
 * @param deadline - Untrusted timeout field
 * @returns Field errors, empty for omitted, cleared or valid deadlines
 */
function validateMemberTimeout(deadline: unknown): FieldError[] {
  if (deadline === undefined || deadline === null) return []
  if (typeof deadline !== 'string') return [typeError('string')]

  const timestamp = Date.parse(deadline)
  const calendarDate = deadline.slice(0, 10)
  const calendarTimestamp = Date.parse(`${calendarDate}T00:00:00Z`)
  if (
    !TIMEOUT_TIMESTAMP.test(deadline) ||
    !Number.isFinite(timestamp) ||
    !Number.isFinite(calendarTimestamp) ||
    new Date(calendarTimestamp).toISOString().slice(0, 10) !== calendarDate
  ) {
    return [
      {
        code: 'BASE_TYPE_BAD_FORMAT',
        message: 'Must be a valid ISO8601 timestamp with a timezone.',
      },
    ]
  }
  return timestamp > Date.now() + TIMEOUT_MAX_MS
    ? [
        {
          code: 'TIMEOUT_DURATION_TOO_LONG',
          message: 'Timeout must not exceed 28 days in the future.',
        },
      ]
    : []
}

/** Guild member update request type */
export interface GuildMemberUpdatePayload {
  nick?: string | null
  roles?: string[]
  /** Server mute; requires the target to be connected to voice */
  mute?: boolean | null
  /** Server deafen; requires the target to be connected to voice */
  deaf?: boolean | null
  /** Voice/stage channel to move a connected target to; null disconnects */
  channel_id?: string | null
  communication_disabled_until?: string | null
}

/**
 * Validates a nullable strict boolean member field.
 * @param value - Field value
 * @returns Field errors (empty when valid)
 */
function validateNullableBoolean(value: unknown): FieldError[] {
  return value === undefined || value === null || typeof value === 'boolean'
    ? []
    : [{ code: 'BASE_TYPE_BOOLEAN', message: 'Must be either true or false.' }]
}

/**
 * Validates a nullable snowflake string without losing precision.
 * @param value - Field value
 * @returns Field errors (empty when valid)
 */
function validateNullableSnowflake(value: unknown): FieldError[] {
  if (value === undefined || value === null) return []
  return typeof value === 'string' &&
    /^[1-9]\d{0,19}$/.test(value) &&
    BigInt(value) <= 18_446_744_073_709_551_615n
    ? []
    : [
        {
          code: 'NUMBER_TYPE_COERCE',
          message: `Value "${typeof value === 'string' ? value : JSON.stringify(value)}" is not snowflake.`,
        },
      ]
}

/**
 * Validates a guild member update payload: nickname, timeout deadline and the
 * voice moderation fields (mute, deaf, channel_id).
 * @param payload - Payload to validate
 * @returns Validation error map (empty when valid)
 */
export function validateGuildMemberUpdate(
  payload: GuildMemberUpdatePayload
): ValidationErrors {
  const errors: ValidationErrors = {}
  const timeoutErrors = validateMemberTimeout(
    payload.communication_disabled_until
  )
  if (timeoutErrors.length > 0) {
    errors.communication_disabled_until = { _errors: timeoutErrors }
  }
  if (payload.nick !== undefined && payload.nick !== null) {
    if (typeof payload.nick !== 'string') {
      errors.nick = { _errors: [typeError('string')] }
    } else if (payload.nick.length > NICK_MAX) {
      errors.nick = { _errors: [maxLengthError(NICK_MAX)] }
    }
  }
  const fieldErrors = {
    mute: validateNullableBoolean(payload.mute),
    deaf: validateNullableBoolean(payload.deaf),
    channel_id: validateNullableSnowflake(payload.channel_id),
  }
  for (const [field, fieldErrorList] of Object.entries(fieldErrors)) {
    if (fieldErrorList.length > 0) errors[field] = { _errors: fieldErrorList }
  }

  return errors
}

/** Emoji limit values */
export const EMOJI_LIMITS = {
  NAME_MIN: 2,
  NAME_MAX: 32,
} as const

/** Emoji creation request type */
export interface EmojiCreatePayload {
  name?: string
  image?: unknown
  roles?: string[] | null
}

/** Emoji update request type */
export interface EmojiUpdatePayload {
  name?: string
  roles?: string[] | null
}

/**
 * Validates an emoji name: presence and length (2-32).
 * @param name - Emoji name
 * @param required - Whether the name is required (true for creation)
 * @returns Field error array (empty when valid)
 */
function validateEmojiName(name: unknown, required: boolean): FieldError[] {
  if (name === undefined) {
    return required ? [requiredError()] : []
  }
  if (typeof name !== 'string') {
    return [typeError('string')]
  }
  return name.length < EMOJI_LIMITS.NAME_MIN ||
    name.length > EMOJI_LIMITS.NAME_MAX
    ? [
        {
          code: 'BASE_TYPE_BAD_LENGTH',
          message: `Must be between ${EMOJI_LIMITS.NAME_MIN} and ${EMOJI_LIMITS.NAME_MAX} in length.`,
        },
      ]
    : []
}

/**
 * Validates an emoji `roles` field: when present, it must be an array of
 * Snowflake strings. `null`/`undefined` are treated as "not provided".
 * @param roles - Roles value from the payload (untrusted at runtime)
 * @returns Field error array (empty when valid)
 */
function validateEmojiRoles(roles: unknown): FieldError[] {
  if (roles === undefined || roles === null) {
    return []
  }
  if (!Array.isArray(roles)) {
    return [typeError('array')]
  }
  return roles.some((role) => typeof role !== 'string')
    ? [typeError('array[string]')]
    : []
}

/**
 * Validates an emoji creation payload: `name` (required, 2-32), `image`
 * (required), and `roles` (optional array of Snowflake strings).
 * @param payload - Payload to validate
 * @returns Validation error map (empty when valid)
 */
export function validateEmojiCreate(
  payload: EmojiCreatePayload
): ValidationErrors {
  const errors: ValidationErrors = {}
  const nameErrors = validateEmojiName(payload.name, true)
  if (nameErrors.length > 0) errors.name = { _errors: nameErrors }
  if (payload.image === undefined) {
    errors.image = { _errors: [requiredError()] }
  } else if (typeof payload.image !== 'string' || payload.image.length === 0) {
    errors.image = { _errors: [typeError('string')] }
  }
  const roleErrors = validateEmojiRoles(payload.roles)
  if (roleErrors.length > 0) errors.roles = { _errors: roleErrors }
  return errors
}

/**
 * Validates an emoji update payload: `name` (optional, 2-32) and `roles`
 * (optional array of Snowflake strings).
 * @param payload - Payload to validate
 * @returns Validation error map (empty when valid)
 */
export function validateEmojiUpdate(
  payload: EmojiUpdatePayload
): ValidationErrors {
  const errors: ValidationErrors = {}
  const nameErrors = validateEmojiName(payload.name, false)
  if (nameErrors.length > 0) errors.name = { _errors: nameErrors }
  const roleErrors = validateEmojiRoles(payload.roles)
  if (roleErrors.length > 0) errors.roles = { _errors: roleErrors }
  return errors
}

/** Ban creation request type */
export interface BanCreatePayload {
  delete_message_seconds?: number | null
  delete_message_days?: number | null
}

/** Maximum value for delete_message_seconds (7 days in seconds) */
const DELETE_MESSAGE_SECONDS_MAX = 604_800
/** Maximum value for delete_message_days */
const DELETE_MESSAGE_DAYS_MAX = 7

/**
 * Validates a ban creation payload: `delete_message_seconds` and
 * `delete_message_days` ranges. Both fields are optional.
 * @param payload - Payload to validate
 * @returns Validation error map (empty when valid)
 */
export function validateBanCreate(payload: BanCreatePayload): ValidationErrors {
  const errors: ValidationErrors = {}

  const seconds = payload.delete_message_seconds
  if (
    seconds !== undefined &&
    seconds !== null &&
    (!Number.isSafeInteger(seconds) ||
      seconds < 0 ||
      seconds > DELETE_MESSAGE_SECONDS_MAX)
  ) {
    errors.delete_message_seconds = {
      _errors: [
        {
          code: 'NUMBER_TYPE_MAX',
          message: `Must be an integer between 0 and ${DELETE_MESSAGE_SECONDS_MAX}.`,
        },
      ],
    }
  }

  const days = payload.delete_message_days
  if (
    days !== undefined &&
    days !== null &&
    (!Number.isSafeInteger(days) || days < 0 || days > DELETE_MESSAGE_DAYS_MAX)
  ) {
    errors.delete_message_days = {
      _errors: [
        {
          code: 'NUMBER_TYPE_MAX',
          message: `Must be an integer between 0 and ${DELETE_MESSAGE_DAYS_MAX}.`,
        },
      ],
    }
  }

  return errors
}
