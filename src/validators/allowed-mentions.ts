/**
 * Allowed-mentions validation
 *
 * Covers the parts of `allowed_mentions` that decide role mentions. User
 * mentions and `replied_user` are accepted without being modeled.
 */

import { isSnowflakeString } from './bulk-delete'
import { parseJsonNumbersAsText, typeError, type FieldError } from './common'

/** Mention types that `allowed_mentions.parse` accepts */
const ALLOWED_MENTION_TYPES: ReadonlySet<unknown> = new Set([
  'users',
  'roles',
  'everyone',
])

/** Validated `allowed_mentions` fields that decide role mentions */
export interface AllowedMentions {
  /** Mention types allowed for every mention of that type */
  parse?: (string | null)[] | null
  /** Role IDs allowed individually */
  roles?: (string | null)[] | null
}

/**
 * Reads `allowed_mentions` from a message body, with numbers as their source
 * text: libraries such as discord.py send role IDs as JSON integers, which
 * JSON.parse would round.
 * @param rawJson - JSON source of the message body
 * @returns Unvalidated field, or undefined when absent or unreadable
 */
export function readAllowedMentions(rawJson: string): unknown {
  const payload = parseJsonNumbersAsText(rawJson)
  return typeof payload === 'object' && payload !== null
    ? (payload as { allowed_mentions?: unknown }).allowed_mentions
    : undefined
}

/**
 * Nests one error below `allowed_mentions`, as Discord does.
 * @param path - Keys from `allowed_mentions` to the offending value
 * @param error - Error to report
 * @returns Error tree for the response's `errors` object
 */
function allowedMentionsError(
  path: string[],
  error: FieldError
): Record<string, unknown> {
  let tree: Record<string, unknown> = { _errors: [error] }
  for (const key of path.toReversed()) tree = { [key]: tree }
  return { allowed_mentions: tree }
}

/**
 * Validates `allowed_mentions` and reports the first problem.
 * @param value - Field returned by readAllowedMentions
 * @returns Error tree for the response's `errors` object (empty when valid)
 */
export function validateAllowedMentions(
  value: unknown
): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    return allowedMentionsError([], typeError('object'))
  }
  const { parse, roles } = value as { parse?: unknown; roles?: unknown }
  const parseEntries: unknown = parse ?? []
  if (!Array.isArray(parseEntries)) {
    return allowedMentionsError(['parse'], typeError('array'))
  }
  const roleEntries: unknown = roles ?? []
  if (!Array.isArray(roleEntries)) {
    return allowedMentionsError(['roles'], typeError('array'))
  }
  for (const [index, entry] of parseEntries.entries()) {
    if (entry !== null && !ALLOWED_MENTION_TYPES.has(entry)) {
      return allowedMentionsError(['parse', String(index)], {
        code: 'ENUM_TYPE_COERCE',
        message: `Value "${typeof entry === 'string' ? entry : JSON.stringify(entry)}" is not a valid enum value.`,
      })
    }
  }
  for (const [index, entry] of roleEntries.entries()) {
    if (entry !== null && !isSnowflakeString(entry)) {
      return allowedMentionsError(
        ['roles', String(index)],
        typeError('snowflake')
      )
    }
  }
  // A list without IDs does not conflict: Discord documents falsy values as
  // absent.
  return parseEntries.includes('roles') &&
    roleEntries.some((entry) => entry !== null)
    ? allowedMentionsError([], {
        code: 'MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE',
        message: 'parse:["roles"] and roles: [ids...] are mutually exclusive.',
      })
    : {}
}
