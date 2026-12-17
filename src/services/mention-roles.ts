/**
 * Role mention resolution
 *
 * Computes a message's `mention_roles` from its content and the request's
 * `allowed_mentions`.
 */

import type { Database } from '../db'
import type { AllowedMentions } from '../validators/allowed-mentions'
import { getGuildIdForChannel } from './messages'

/**
 * Inline code and fenced blocks: a run of backticks up to the next run of the
 * same length.
 */
const CODE_PATTERN = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g

/**
 * Resolves the roles a message mentions: existing roles of the channel's guild
 * that the content mentions outside code and that `allowed_mentions` permits.
 * The `@everyone` role is not modeled, and neither are sender permissions or
 * the role's `mentionable` flag.
 * @param db - Database
 * @param channelId - Channel of the message (a DM has no roles)
 * @param content - Message content; anything but a string mentions nothing
 * @param allowedMentions - Validated request field; absent or null allows all
 * @returns Distinct role IDs, in no particular order
 */
export function resolveMentionRoles(
  db: Database,
  channelId: string,
  content: unknown,
  allowedMentions: AllowedMentions | null | undefined
): string[] {
  const guildId = getGuildIdForChannel(db, channelId)
  if (guildId === undefined || typeof content !== 'string') return []

  const { parse, roles } = allowedMentions ?? { parse: ['roles'] }
  const allowsAll = parse?.includes('roles') ?? false
  const findRole = db.prepare(
    'SELECT 1 FROM roles WHERE id = ? AND guild_id = ?'
  )
  const mentioned = new Set(
    content
      // A space keeps the text around removed code from forming a mention.
      .replaceAll(CODE_PATTERN, ' ')
      .matchAll(/<@&(\d+)>/g)
      .map((match) => match[1])
  )
  return [...mentioned].filter(
    (id) =>
      id !== guildId &&
      (allowsAll || (roles?.includes(id) ?? false)) &&
      findRole.get(id, guildId) !== undefined
  )
}
