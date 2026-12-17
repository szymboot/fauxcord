/**
 * SQLite database initialization and migration
 *
 * Uses better-sqlite3 and runs in WAL mode.
 */

import {
  getRestFaultRuntime,
  recoverRestFaultOutcomes,
} from './services/rest-faults'
import { getRestPageHolds } from './services/rest-page-holds'
import { getRestMemberReadHolds } from './services/rest-member-read-holds'
import { parseReactionEmoji, reactionEmojiKey } from './services/reaction-emoji'
import { storedTimestampFromSnowflake } from './timestamp'
import BetterSqlite3 from 'better-sqlite3'
import type { Database } from 'better-sqlite3'

/** Adds persisted component snapshots to databases created before component support. */
function migrateMessageComponents(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(messages)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'components')) {
    db.exec(
      "ALTER TABLE messages ADD COLUMN components TEXT NOT NULL DEFAULT '[]'"
    )
  }
}

/**
 * Adds resolved role mentions to databases created before they were stored.
 * Older messages keep the empty list they were always returned with.
 * @param db - Database instance
 */
function migrateMessageMentionRoles(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(messages)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'mention_roles')) {
    db.exec(
      "ALTER TABLE messages ADD COLUMN mention_roles TEXT NOT NULL DEFAULT '[]'"
    )
  }
}

/**
 * Re-derives the creation time of stored messages whose ID is a valid
 * Snowflake, for databases written before `created_at` came from the ID. Other
 * messages keep their value, and consistent rows are not rewritten.
 * @param db - Database instance
 */
function migrateMessageCreatedAt(db: Database): void {
  const rows = db.prepare('SELECT id, created_at FROM messages').all() as {
    id: string
    created_at: string
  }[]
  // A whole-second edit time of the creation second would now precede it. The
  // current edit time is compared in SQL so that a concurrent edit survives.
  const update = db.prepare(
    `UPDATE messages SET created_at = @createdAt,
       edited_at = CASE WHEN edited_at = substr(@createdAt, 1, 19)
         THEN @createdAt ELSE edited_at END
     WHERE id = @id`
  )
  db.transaction(() => {
    for (const row of rows) {
      const createdAt = storedTimestampFromSnowflake(row.id)
      if (createdAt && createdAt !== row.created_at) {
        update.run({ createdAt, id: row.id })
      }
    }
  })()
}

/** Thread-related columns added to the `channels` table, with their DDL. */
const CHANNELS_THREAD_COLUMNS: Record<string, string> = {
  owner_id: 'TEXT',
  archived: 'INTEGER NOT NULL DEFAULT 0',
  auto_archive_duration: 'INTEGER NOT NULL DEFAULT 1440',
  locked: 'INTEGER NOT NULL DEFAULT 0',
  invitable: 'INTEGER NOT NULL DEFAULT 1',
  archive_timestamp: 'TEXT',
}

/**
 * Adds thread-related columns to an existing `channels` table when missing.
 * `CREATE TABLE IF NOT EXISTS` never alters an existing table, so a database
 * created before thread support would otherwise lack these columns and cause
 * thread INSERT/SELECTs to fail at runtime.
 * @param db - Database instance
 */
function migrateChannelsThreadColumns(db: Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(channels)').all() as { name: string }[]).map(
      (col) => col.name
    )
  )
  for (const [name, ddl] of Object.entries(CHANNELS_THREAD_COLUMNS)) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE channels ADD COLUMN ${name} ${ddl}`)
    }
  }
}

/** Additional channel feature columns (voice status), independent of thread support. */
const CHANNELS_FEATURE_COLUMNS: Record<string, string> = {
  voice_status: 'TEXT',
  typing_at: 'TEXT',
  // Voice/stage settings; NULL means Discord's default for the channel type.
  bitrate: 'INTEGER',
  user_limit: 'INTEGER',
  rtc_region: 'TEXT',
  video_quality_mode: 'INTEGER',
}

/** Guild columns added after the initial guild schema (AFK settings, bot presence). */
const GUILDS_AFK_COLUMNS: Record<string, string> = {
  afk_channel_id: 'TEXT REFERENCES channels(id) ON DELETE SET NULL',
  afk_timeout: 'INTEGER NOT NULL DEFAULT 300',
  // 0 once the owning bot left, was kicked or banned; the fixture survives.
  bot_present: 'INTEGER NOT NULL DEFAULT 1',
}

/**
 * Adds the later guild columns to an existing `guilds` table when missing.
 * @param db - Database instance
 */
function migrateGuildAfkColumns(db: Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(guilds)').all() as { name: string }[]).map(
      (col) => col.name
    )
  )
  for (const [name, ddl] of Object.entries(GUILDS_AFK_COLUMNS)) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE guilds ADD COLUMN ${name} ${ddl}`)
    }
  }
}

/**
 * Adds channel feature columns (currently just voice_status) to an
 * existing `channels` table when missing. Kept separate from
 * migrateChannelsThreadColumns so voice-related migrations stay
 * independent of thread-support semantics.
 * @param db - Database instance
 */
function migrateChannelsFeatureColumns(db: Database): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(channels)').all() as { name: string }[]).map(
      (col) => col.name
    )
  )
  for (const [name, ddl] of Object.entries(CHANNELS_FEATURE_COLUMNS)) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE channels ADD COLUMN ${name} ${ddl}`)
    }
  }
}

/**
 * Adds the animated flag to guild emojis created before custom reaction support.
 * @param db - Database instance
 */
function migrateEmojiAnimated(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(emojis)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'animated')) {
    db.exec('ALTER TABLE emojis ADD COLUMN animated INTEGER NOT NULL DEFAULT 0')
  }
}

/**
 * Rewrites legacy custom reaction keys (`name:id` / `a:name:id`) to the stable
 * `custom:<id>` key, merging duplicates of the same user and emoji.
 * @param db - Database instance
 */
function migrateCustomReactionKeys(db: Database): void {
  const rows = db
    .prepare("SELECT id, emoji FROM reactions WHERE emoji LIKE '%:%'")
    .all() as { id: number; emoji: string }[]
  const update = db.prepare(
    'UPDATE OR IGNORE reactions SET emoji = ? WHERE id = ?'
  )
  const remove = db.prepare('DELETE FROM reactions WHERE id = ?')
  db.transaction(() => {
    for (const row of rows) {
      const parsed = parseReactionEmoji(row.emoji)
      const key = reactionEmojiKey(parsed)
      // Compare exactly in JS: SQLite LIKE is case-insensitive, so a legacy
      // `Custom:<id>` key must not be mistaken for a stable `custom:<id>` one.
      if (parsed.id === null || key === row.emoji) continue
      // A no-op update means the stable key already exists for that user.
      if (update.run(key, row.id).changes === 0) {
        remove.run(row.id)
      }
    }
  })()
}

/**
 * Adds nullable global display names to databases created before fixture support.
 * @param db - Database instance
 */
function migrateUserGlobalName(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(users)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'global_name')) {
    db.exec('ALTER TABLE users ADD COLUMN global_name TEXT')
  }
}

/**
 * Adds timeout state to existing guild memberships without changing other fields.
 * @param db - Database instance
 */
function migrateMemberTimeout(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(guild_members)').all() as {
    name: string
  }[]
  if (
    columns.every((column) => column.name !== 'communication_disabled_until')
  ) {
    db.exec(
      'ALTER TABLE guild_members ADD COLUMN communication_disabled_until TEXT'
    )
  }
}

/**
 * Adds nullable boost dates to existing guild memberships.
 * @param db - Database instance
 */
function migrateMemberPremiumSince(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(guild_members)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'premium_since')) {
    db.exec('ALTER TABLE guild_members ADD COLUMN premium_since TEXT')
  }
}

/**
 * Adds the per-invite INVITE_DELETE-on-exhaustion switch to databases created
 * before the event existed; existing invites keep emitting (the default).
 * @param db - Database instance
 */
function migrateInviteDeleteEvent(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(invites)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'delete_event_on_exhaustion')) {
    db.exec(
      'ALTER TABLE invites ADD COLUMN delete_event_on_exhaustion INTEGER NOT NULL DEFAULT 1'
    )
  }
}

/**
 * Generalises the audit-log entry table, created for MESSAGE_DELETE only, to
 * hold other action types: `action_type`, `reason` and a JSON `changes` array
 * are added, and `target_id`, `channel_id` and `count` become nullable (an
 * INVITE_DELETE entry has no target ID and no options). SQLite cannot drop a
 * NOT NULL constraint in place, so older tables are rebuilt with their rows.
 * @param db - Database instance
 */
function migrateAuditLogEntryTypes(db: Database): void {
  const columns = db
    .prepare('PRAGMA table_info(guild_audit_log_entries)')
    .all() as { name: string }[]
  if (columns.some((column) => column.name === 'action_type')) return
  db.transaction(() => {
    db.exec(`
      ALTER TABLE guild_audit_log_entries RENAME TO guild_audit_log_entries_old;
      CREATE TABLE guild_audit_log_entries (
        id          TEXT PRIMARY KEY,
        guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
        user_id     TEXT NOT NULL,
        target_id   TEXT,
        channel_id  TEXT,
        count       TEXT,
        action_type INTEGER NOT NULL DEFAULT 72,
        reason      TEXT,
        changes     TEXT
      );
      INSERT INTO guild_audit_log_entries
        (id, guild_id, user_id, target_id, channel_id, count)
        SELECT id, guild_id, user_id, target_id, channel_id, count
        FROM guild_audit_log_entries_old;
      DROP TABLE guild_audit_log_entries_old;
      CREATE INDEX IF NOT EXISTS guild_audit_log_entries_guild
        ON guild_audit_log_entries(guild_id);
    `)
  })()
}

/**
 * Adds the invoking user's locale to existing interactions, including a
 * default for rows and callers created before locale support.
 * @param db - Database instance
 */
function migrateInteractionLocale(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'locale')) {
    db.exec(
      "ALTER TABLE interactions ADD COLUMN locale TEXT NOT NULL DEFAULT 'en-US'"
    )
  }
}

/**
 * Adds accepted callback types without guessing the mode of legacy responses.
 * @param db - Database instance
 */
function migrateInteractionCallbackType(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'initial_callback_type')) {
    db.exec('ALTER TABLE interactions ADD COLUMN initial_callback_type INTEGER')
  }
}

/**
 * Adds the normalized modal a bot showed through a type-9 callback.
 * @param db - Database instance
 */
function migrateInteractionModal(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'modal_json')) {
    db.exec('ALTER TABLE interactions ADD COLUMN modal_json TEXT')
  }
}

/**
 * Adds the normalized choices an autocomplete result (type 8) carried and the
 * latest callback type refused for the interaction's type.
 * @param db - Database instance
 */
function migrateInteractionAutocomplete(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  for (const [name, type] of [
    ['choices_json', 'TEXT'],
    ['rejected_callback_type', 'INTEGER'],
  ] as const) {
    if (columns.every((column) => column.name !== name)) {
      db.exec(`ALTER TABLE interactions ADD COLUMN ${name} ${type}`)
    }
  }
}

/**
 * Adds the message snapshot a component click (and a modal opened from it)
 * carries.
 * @param db - Database instance
 */
function migrateInteractionMessage(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'message_json')) {
    db.exec('ALTER TABLE interactions ADD COLUMN message_json TEXT')
  }
}

/**
 * Adds the interaction token expiry (epoch milliseconds). Rows without a
 * value fall back to 15 minutes after `created_at`, so existing rows expire
 * like newly created ones.
 * @param db - Database instance
 */
function migrateInteractionTokenExpiry(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  if (columns.every((column) => column.name !== 'token_expires_at')) {
    db.exec('ALTER TABLE interactions ADD COLUMN token_expires_at INTEGER')
  }
}

/**
 * Adds the creation instant (epoch milliseconds) the opt-in initial callback
 * deadline is measured from, the deadline control armed when the interaction
 * was created, and the latest deadline rejection. Rows without a control
 * predate it (or were created unarmed) and never have a deadline.
 * @param db - Database instance
 */
function migrateInteractionCallbackDeadline(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
    name: string
  }[]
  for (const [name, type] of [
    ['created_at_ms', 'INTEGER'],
    ['deadline_control_id', 'TEXT'],
    ['rejected_reason', 'TEXT'],
    ['rejected_at', 'INTEGER'],
  ] as const) {
    if (columns.every((column) => column.name !== name)) {
      db.exec(`ALTER TABLE interactions ADD COLUMN ${name} ${type}`)
    }
  }
}

/** Preserves legacy controls while admitting bot-scoped user route selectors. */
function migrateRestFaultSelectors(db: Database): void {
  // Immediate: another initializer must not alter the schema between the column
  // read and this connection's own changes.
  const migrate = db.transaction(() => {
    const columns = db.prepare('PRAGMA table_info(test_rest_faults)').all() as {
      name: string
    }[]
    if (columns.every((column) => column.name !== 'query'))
      db.exec(
        "ALTER TABLE test_rest_faults ADD COLUMN query TEXT NOT NULL DEFAULT ''"
      )
    for (const [name, definition] of [
      ['options', "TEXT NOT NULL DEFAULT '{}'"],
      ['outcomes', "TEXT NOT NULL DEFAULT '{}'"],
      ['expires_at', 'INTEGER NOT NULL DEFAULT 0'],
      ['owner_token', 'TEXT'],
      ['pending_owners', "TEXT NOT NULL DEFAULT '{}'"],
      ['releases', 'INTEGER NOT NULL DEFAULT 0'],
    ]) {
      if (columns.every((column) => column.name !== name))
        db.exec(`ALTER TABLE test_rest_faults ADD COLUMN ${name} ${definition}`)
    }
    db.exec(`
      DROP INDEX IF EXISTS idx_active_rest_fault;
      CREATE UNIQUE INDEX idx_active_rest_fault
        ON test_rest_faults(method, path,
          COALESCE(json_extract(options, '$.message_id'), ''))
        WHERE remaining > 0 AND method != 'GET'
          AND path != '/users/@me/channels';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_active_rest_dm_fault
        ON test_rest_faults(guild_id, COALESCE(json_extract(options, '$.recipient_id'), ''))
        WHERE remaining > 0 AND method = 'POST' AND path = '/users/@me/channels';
      DROP INDEX IF EXISTS idx_active_rest_get_fault;
      CREATE UNIQUE INDEX idx_active_rest_get_fault
        ON test_rest_faults(method, path, guild_id, query)
        WHERE remaining > 0 AND method = 'GET';
    `)
  })
  migrate.immediate()
}

/**
 * Rebuilds a legacy `reactions` table so normal (type 0) and burst (type 1)
 * memberships are distinct rows. SQLite cannot alter a UNIQUE constraint in
 * place, so the table is copied into the typed schema; every legacy row was a
 * normal reaction and keeps its ID and creation time.
 * @param db - Database instance
 */
function migrateReactionTypes(db: Database): void {
  const columns = db.prepare('PRAGMA table_info(reactions)').all() as {
    name: string
  }[]
  if (columns.some((column) => column.name === 'type')) return
  db.transaction(() => {
    db.exec(`
      CREATE TABLE reactions_typed (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        user_id    TEXT NOT NULL,
        emoji      TEXT NOT NULL,
        type       INTEGER NOT NULL DEFAULT 0 CHECK (type IN (0, 1)),
        burst_colors TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (message_id, user_id, emoji, type)
      );
      INSERT INTO reactions_typed (id, message_id, user_id, emoji, created_at)
        SELECT id, message_id, user_id, emoji, created_at FROM reactions;
      DROP TABLE reactions;
      ALTER TABLE reactions_typed RENAME TO reactions;
      CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id);
    `)
  })()
}

/**
 * Initializes the database and creates tables.
 * @param dbPath - SQLite file path (":memory:" for an in-memory DB)
 * @returns Initialized Database instance
 */
export function initializeDatabase(dbPath: string): Database {
  const db = new BetterSqlite3(dbPath)

  // Performance and integrity settings
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA synchronous = NORMAL')

  db.exec(`
    CREATE TABLE IF NOT EXISTS bots (
      token         TEXT PRIMARY KEY,
      user_id       TEXT NOT NULL,
      username      TEXT NOT NULL DEFAULT 'MockBot',
      discriminator TEXT NOT NULL DEFAULT '0',
      bot           INTEGER NOT NULL DEFAULT 1,
      avatar        TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      username      TEXT NOT NULL,
      discriminator TEXT NOT NULL DEFAULT '0',
      avatar        TEXT,
      global_name   TEXT,
      bot           INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS guilds (
      id                              TEXT PRIMARY KEY,
      name                            TEXT NOT NULL,
      icon                            TEXT,
      owner_id                        TEXT NOT NULL,
      bot_token                       TEXT NOT NULL REFERENCES bots(token) ON DELETE CASCADE,
      verification_level              INTEGER NOT NULL DEFAULT 0,
      default_message_notifications   INTEGER NOT NULL DEFAULT 0,
      explicit_content_filter         INTEGER NOT NULL DEFAULT 0,
      premium_tier                    INTEGER NOT NULL DEFAULT 0,
      preferred_locale                TEXT NOT NULL DEFAULT 'en-US',
      afk_channel_id                  TEXT REFERENCES channels(id) ON DELETE SET NULL,
      afk_timeout                     INTEGER NOT NULL DEFAULT 300,
      bot_present                     INTEGER NOT NULL DEFAULT 1,
      created_at                      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Setups whose bot left, was kicked or banned from a guild that survived.
    -- Their sessions never see that guild again, even after another setup
    -- takes it over or their own setup is deleted (sessions outlive it).
    -- Re-listing the guild under the same token in setup clears the row.
    CREATE TABLE IF NOT EXISTS guild_bot_removals (
      guild_id  TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      bot_token TEXT NOT NULL,
      PRIMARY KEY (guild_id, bot_token)
    );

    CREATE TABLE IF NOT EXISTS guild_audit_log_entries (
      id          TEXT PRIMARY KEY,
      guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id     TEXT NOT NULL,
      target_id   TEXT,
      channel_id  TEXT,
      count       TEXT,
      action_type INTEGER NOT NULL DEFAULT 72,
      reason      TEXT,
      changes     TEXT
    );
    CREATE INDEX IF NOT EXISTS guild_audit_log_entries_guild
      ON guild_audit_log_entries(guild_id);

    CREATE TABLE IF NOT EXISTS test_audit_log_responses (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      query TEXT NOT NULL,
      entries TEXT NOT NULL,
      times INTEGER NOT NULL,
      ttl_ms INTEGER NOT NULL,
      remaining INTEGER NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS test_audit_log_response_scope
      ON test_audit_log_responses(guild_id, bot_id, query);

    CREATE TABLE IF NOT EXISTS test_audit_log_response_owners (
      ownership_key TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      response_id TEXT UNIQUE REFERENCES test_audit_log_responses(id)
        ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS channels (
      id                    TEXT PRIMARY KEY,
      guild_id              TEXT REFERENCES guilds(id) ON DELETE CASCADE,
      type                  INTEGER NOT NULL DEFAULT 0,
      name                  TEXT,
      topic                 TEXT,
      nsfw                  INTEGER NOT NULL DEFAULT 0,
      position              INTEGER NOT NULL DEFAULT 0,
      rate_limit_per_user   INTEGER NOT NULL DEFAULT 0,
      parent_id             TEXT,
      last_message_id       TEXT,
      owner_id              TEXT,
      archived              INTEGER NOT NULL DEFAULT 0,
      auto_archive_duration INTEGER NOT NULL DEFAULT 1440,
      locked                INTEGER NOT NULL DEFAULT 0,
      invitable             INTEGER NOT NULL DEFAULT 1,
      archive_timestamp     TEXT,
      voice_status          TEXT,
      typing_at             TEXT,
      bitrate               INTEGER,
      user_limit            INTEGER,
      rtc_region            TEXT,
      video_quality_mode    INTEGER,
      created_at            TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_channels_guild ON channels(guild_id);

    CREATE TABLE IF NOT EXISTS test_closed_dms (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      owner_token TEXT NOT NULL REFERENCES bots(token) ON DELETE CASCADE,
      UNIQUE (guild_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_closed_dms_owner
      ON test_closed_dms(owner_token);

    CREATE TABLE IF NOT EXISTS test_interaction_callback_deadlines (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL UNIQUE REFERENCES guilds(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      owner_token TEXT NOT NULL REFERENCES bots(token) ON DELETE CASCADE,
      deadline_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_callback_deadlines_owner
      ON test_interaction_callback_deadlines(owner_token);

    CREATE TABLE IF NOT EXISTS test_rest_faults (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER NOT NULL,
      code INTEGER NOT NULL,
      message TEXT NOT NULL,
      times INTEGER NOT NULL,
      remaining INTEGER NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS channel_recipients (
      channel_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY (channel_id, user_id),
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_channel_recipients_channel ON channel_recipients(channel_id);

    CREATE TABLE IF NOT EXISTS polls (
      message_id TEXT PRIMARY KEY,
      question TEXT NOT NULL,
      allow_multiselect INTEGER NOT NULL DEFAULT 0,
      expiry TEXT,
      finalized INTEGER NOT NULL DEFAULT 0,
      layout_type INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS poll_answers (
      id INTEGER NOT NULL,
      message_id TEXT NOT NULL,
      text TEXT NOT NULL,
      emoji TEXT,
      PRIMARY KEY (message_id, id),
      FOREIGN KEY (message_id) REFERENCES polls(message_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS poll_votes (
      message_id TEXT NOT NULL,
      answer_id INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      PRIMARY KEY (message_id, answer_id, user_id),
      FOREIGN KEY (message_id) REFERENCES polls(message_id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_poll_votes_message ON poll_votes(message_id);

    CREATE TABLE IF NOT EXISTS channel_overwrites (
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      id         TEXT NOT NULL,
      type       INTEGER NOT NULL,
      allow      TEXT NOT NULL DEFAULT '0',
      deny       TEXT NOT NULL DEFAULT '0',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (channel_id, id)
    );

    CREATE INDEX IF NOT EXISTS idx_channel_overwrites_channel ON channel_overwrites(channel_id);

    CREATE TABLE IF NOT EXISTS thread_members (
      thread_id      TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id        TEXT NOT NULL,
      join_timestamp TEXT NOT NULL DEFAULT (datetime('now')),
      flags          INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_thread_members_thread ON thread_members(thread_id);

    CREATE TABLE IF NOT EXISTS guild_bans (
      guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id    TEXT NOT NULL,
      reason     TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (guild_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_bans_guild ON guild_bans(guild_id);

    CREATE TABLE IF NOT EXISTS guild_members (
      guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id    TEXT NOT NULL REFERENCES users(id),
      nick       TEXT,
      joined_at  TEXT NOT NULL DEFAULT (datetime('now')),
      deaf       INTEGER NOT NULL DEFAULT 0,
      mute       INTEGER NOT NULL DEFAULT 0,
      flags      INTEGER NOT NULL DEFAULT 0,
      communication_disabled_until TEXT,
      premium_since TEXT,
      PRIMARY KEY (guild_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_members_guild ON guild_members(guild_id);

    CREATE TABLE IF NOT EXISTS roles (
      id          TEXT PRIMARY KEY,
      guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name        TEXT NOT NULL DEFAULT 'new role',
      color       INTEGER NOT NULL DEFAULT 0,
      hoist       INTEGER NOT NULL DEFAULT 0,
      position    INTEGER NOT NULL DEFAULT 0,
      permissions TEXT NOT NULL DEFAULT '0',
      managed     INTEGER NOT NULL DEFAULT 0,
      mentionable INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_roles_guild ON roles(guild_id);

    CREATE TABLE IF NOT EXISTS emojis (
      id          TEXT PRIMARY KEY,
      guild_id    TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name        TEXT NOT NULL,
      user_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
      roles       TEXT NOT NULL DEFAULT '[]',
      animated    INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_emojis_guild ON emojis(guild_id);

    CREATE TABLE IF NOT EXISTS member_roles (
      guild_id TEXT NOT NULL,
      user_id  TEXT NOT NULL,
      role_id  TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      PRIMARY KEY (guild_id, user_id, role_id)
    );

    CREATE INDEX IF NOT EXISTS idx_member_roles_member ON member_roles(guild_id, user_id);

    CREATE TABLE IF NOT EXISTS messages (
      id                    TEXT PRIMARY KEY,
      channel_id            TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      author_id             TEXT NOT NULL,
      author_token          TEXT,
      content               TEXT NOT NULL DEFAULT '',
      components            TEXT NOT NULL DEFAULT '[]',
      tts                   INTEGER NOT NULL DEFAULT 0,
      mention_everyone      INTEGER NOT NULL DEFAULT 0,
      mention_roles         TEXT NOT NULL DEFAULT '[]',
      pinned                INTEGER NOT NULL DEFAULT 0,
      type                  INTEGER NOT NULL DEFAULT 0,
      flags                 INTEGER NOT NULL DEFAULT 0,
      referenced_message_id TEXT,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      edited_at             TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);

    -- Retain sent sticker metadata even when its catalog entry is deleted.
    CREATE TABLE IF NOT EXISTS message_stickers (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      format_type INTEGER NOT NULL,
      PRIMARY KEY (message_id, position),
      UNIQUE (message_id, id)
    );

    CREATE TABLE IF NOT EXISTS embeds (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      data       TEXT NOT NULL,
      position   INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_embeds_message ON embeds(message_id);

    CREATE TABLE IF NOT EXISTS attachments (
      id           TEXT PRIMARY KEY,
      message_id   TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      filename     TEXT NOT NULL,
      size         INTEGER NOT NULL,
      content_type TEXT NOT NULL,
      file_path    TEXT NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);

    -- Retained downloads intentionally outlive message deletion. Reset controls
    -- their lifetime; no message FK may cascade away the MIME/path metadata.
    CREATE TABLE IF NOT EXISTS attachment_files (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      author_token TEXT NOT NULL,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      file_path TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_attachment_files_channel
      ON attachment_files(channel_id);
    INSERT OR IGNORE INTO attachment_files
      SELECT a.id, m.channel_id, a.message_id, COALESCE(m.author_token, ''),
             a.filename, a.content_type, a.file_path
      FROM attachments a JOIN messages m ON m.id = a.message_id;

    CREATE TABLE IF NOT EXISTS reactions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id    TEXT NOT NULL,
      emoji      TEXT NOT NULL,
      type       INTEGER NOT NULL DEFAULT 0 CHECK (type IN (0, 1)),
      burst_colors TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (message_id, user_id, emoji, type)
    );

    CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id);

    CREATE TABLE IF NOT EXISTS pins (
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      pinned_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (channel_id, message_id)
    );

    CREATE TABLE IF NOT EXISTS webhooks (
      id         TEXT PRIMARY KEY,
      type       INTEGER NOT NULL DEFAULT 1,
      guild_id   TEXT REFERENCES guilds(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      avatar     TEXT,
      token      TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_webhooks_channel ON webhooks(channel_id);
    CREATE INDEX IF NOT EXISTS idx_webhooks_guild ON webhooks(guild_id);

    CREATE TABLE IF NOT EXISTS oauth2_clients (
      client_id     TEXT PRIMARY KEY,
      client_secret TEXT NOT NULL,
      bot_token     TEXT REFERENCES bots(token) ON DELETE SET NULL,
      redirect_uris TEXT NOT NULL DEFAULT '[]',
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS oauth2_auth_codes (
      code         TEXT PRIMARY KEY,
      client_id    TEXT NOT NULL REFERENCES oauth2_clients(client_id),
      user_id      TEXT NOT NULL,
      scope        TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      expires_at   TEXT NOT NULL,
      used         INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS oauth2_access_tokens (
      token         TEXT PRIMARY KEY,
      client_id     TEXT NOT NULL REFERENCES oauth2_clients(client_id),
      user_id       TEXT,
      scope         TEXT NOT NULL,
      token_type    TEXT NOT NULL DEFAULT 'Bearer',
      expires_at    TEXT NOT NULL,
      refresh_token TEXT UNIQUE
    );

    CREATE TABLE IF NOT EXISTS partner_sdk_provisional_identities (
      client_id           TEXT NOT NULL REFERENCES oauth2_clients(client_id) ON DELETE CASCADE,
      external_auth_token TEXT NOT NULL,
      user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (client_id, external_auth_token)
    );
    CREATE INDEX IF NOT EXISTS idx_partner_sdk_provisional_identities_user
      ON partner_sdk_provisional_identities(user_id);

    CREATE TABLE IF NOT EXISTS invites (
      code        TEXT PRIMARY KEY,
      channel_id  TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      guild_id    TEXT REFERENCES guilds(id) ON DELETE CASCADE,
      inviter_id  TEXT,
      max_age     INTEGER NOT NULL DEFAULT 86400,
      max_uses    INTEGER NOT NULL DEFAULT 0,
      temporary   INTEGER NOT NULL DEFAULT 0,
      uses        INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      delete_event_on_exhaustion INTEGER NOT NULL DEFAULT 1
    );

    CREATE INDEX IF NOT EXISTS idx_invites_channel ON invites(channel_id);

    CREATE TABLE IF NOT EXISTS invite_target_users (
      code            TEXT PRIMARY KEY REFERENCES invites(code) ON DELETE CASCADE,
      raw_csv         TEXT NOT NULL,
      total_users     INTEGER NOT NULL,
      processed_users INTEGER NOT NULL,
      status          INTEGER NOT NULL,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at    TEXT,
      error_message   TEXT
    );

    CREATE TABLE IF NOT EXISTS application_commands (
      id                          TEXT PRIMARY KEY,
      application_id              TEXT NOT NULL,
      guild_id                    TEXT REFERENCES guilds(id) ON DELETE CASCADE,
      type                        INTEGER NOT NULL DEFAULT 1,
      name                        TEXT NOT NULL,
      description                 TEXT NOT NULL DEFAULT '',
      options                     TEXT NOT NULL DEFAULT '[]',
      default_member_permissions  TEXT,
      dm_permission                INTEGER,
      nsfw                        INTEGER NOT NULL DEFAULT 0,
      version                     TEXT NOT NULL,
      created_at                  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_app_commands_app ON application_commands(application_id, guild_id);
    -- SQLite treats NULL as distinct in a plain UNIQUE constraint, which
    -- would let multiple global (guild_id IS NULL) commands share a
    -- name/type; COALESCE to '' so global commands are deduplicated too.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_app_commands_unique
      ON application_commands(application_id, COALESCE(guild_id, ''), type, name);

    CREATE TABLE IF NOT EXISTS application_command_permissions (
      application_id TEXT NOT NULL,
      guild_id       TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      command_id     TEXT NOT NULL REFERENCES application_commands(id) ON DELETE CASCADE,
      permissions    TEXT NOT NULL DEFAULT '[]',
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (guild_id, command_id)
    );

    -- Application-level command permissions: the list Discord stores under
    -- the application ID in the command position. It belongs to no command,
    -- so it cannot live in application_command_permissions (command_id is a
    -- foreign key to application_commands).
    CREATE TABLE IF NOT EXISTS application_level_command_permissions (
      application_id TEXT NOT NULL,
      guild_id       TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      permissions    TEXT NOT NULL DEFAULT '[]',
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (guild_id, application_id)
    );

    CREATE TABLE IF NOT EXISTS interactions (
      id                          TEXT PRIMARY KEY,
      application_id              TEXT NOT NULL,
      token                       TEXT NOT NULL UNIQUE,
      type                        INTEGER NOT NULL,
      locale                      TEXT NOT NULL DEFAULT 'en-US',
      guild_id                    TEXT,
      channel_id                  TEXT,
      command_id                  TEXT,
      data                        TEXT NOT NULL DEFAULT '{}',
      user_id                     TEXT NOT NULL,
      member_json                 TEXT,
      responded                   INTEGER NOT NULL DEFAULT 0,
      initial_callback_type       INTEGER,
      initial_response_message_id TEXT,
      modal_json                  TEXT,
      choices_json                TEXT,
      rejected_callback_type      INTEGER,
      message_json                TEXT,
      token_expires_at            INTEGER,
      created_at_ms               INTEGER,
      deadline_control_id         TEXT,
      rejected_reason             TEXT,
      rejected_at                 INTEGER,
      created_at                  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_interactions_app ON interactions(application_id);

    CREATE TABLE IF NOT EXISTS applications (
      id                       TEXT PRIMARY KEY,
      owner_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name                     TEXT NOT NULL,
      icon                     TEXT,
      description              TEXT NOT NULL DEFAULT '',
      type                     INTEGER,
      cover_image              TEXT,
      primary_sku_id           TEXT,
      guild_id                 TEXT REFERENCES guilds(id) ON DELETE SET NULL,
      rpc_origins              TEXT NOT NULL DEFAULT '[]',
      bot_public               INTEGER NOT NULL DEFAULT 1,
      bot_require_code_grant   INTEGER NOT NULL DEFAULT 0,
      terms_of_service_url     TEXT,
      privacy_policy_url       TEXT,
      custom_install_url       TEXT,
      install_params           TEXT,
      integration_types_config TEXT NOT NULL DEFAULT '{}',
      verify_key               TEXT NOT NULL,
      flags                    INTEGER NOT NULL DEFAULT 0,
      flags_new                TEXT NOT NULL DEFAULT '0',
      max_participants         INTEGER,
      tags                     TEXT NOT NULL DEFAULT '[]',
      created_at               TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_applications_owner ON applications(owner_id);
    -- Recreated on every start so databases created before the
    -- application-level permissions table also clean it up.
    DROP TRIGGER IF EXISTS trg_applications_delete_legacy_state;
    CREATE TRIGGER trg_applications_delete_legacy_state
      AFTER DELETE ON applications
      BEGIN
        DELETE FROM application_command_permissions
          WHERE application_id = OLD.id;
        DELETE FROM application_level_command_permissions
          WHERE application_id = OLD.id;
        DELETE FROM application_commands WHERE application_id = OLD.id;
        DELETE FROM interactions WHERE application_id = OLD.id;
      END;

    CREATE TABLE IF NOT EXISTS skus (
      id             TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      name           TEXT NOT NULL,
      slug           TEXT NOT NULL,
      type           INTEGER NOT NULL DEFAULT 5,
      flags          INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_skus_application ON skus(application_id);

    CREATE TABLE IF NOT EXISTS application_emojis (
      id             TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      name           TEXT NOT NULL,
      user_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
      roles          TEXT NOT NULL DEFAULT '[]',
      require_colons INTEGER NOT NULL DEFAULT 1,
      managed        INTEGER NOT NULL DEFAULT 0,
      animated       INTEGER NOT NULL DEFAULT 0,
      available      INTEGER NOT NULL DEFAULT 1,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_application_emojis_application
      ON application_emojis(application_id);

    CREATE TABLE IF NOT EXISTS entitlements (
      id                 TEXT PRIMARY KEY,
      sku_id             TEXT NOT NULL REFERENCES skus(id) ON DELETE CASCADE,
      application_id     TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      user_id            TEXT REFERENCES users(id) ON DELETE CASCADE,
      guild_id           TEXT REFERENCES guilds(id) ON DELETE CASCADE,
      deleted            INTEGER NOT NULL DEFAULT 0,
      starts_at          TEXT,
      ends_at            TEXT,
      type               INTEGER NOT NULL DEFAULT 1,
      fulfilled_at       TEXT,
      fulfillment_status INTEGER,
      consumed           INTEGER NOT NULL DEFAULT 0,
      gifter_user_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
      parent_id          TEXT REFERENCES entitlements(id) ON DELETE SET NULL,
      created_at         TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (user_id IS NOT NULL OR guild_id IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_entitlements_application
      ON entitlements(application_id, id);
    CREATE INDEX IF NOT EXISTS idx_entitlements_owner_user
      ON entitlements(user_id);
    CREATE INDEX IF NOT EXISTS idx_entitlements_owner_guild
      ON entitlements(guild_id);

    CREATE TABLE IF NOT EXISTS entitlement_consumptions (
      entitlement_id TEXT PRIMARY KEY REFERENCES entitlements(id) ON DELETE CASCADE,
      consumed_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS application_role_connection_metadata (
      application_id            TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      key                       TEXT NOT NULL,
      type                      INTEGER NOT NULL,
      name                      TEXT NOT NULL,
      name_localizations        TEXT,
      description               TEXT NOT NULL,
      description_localizations TEXT,
      PRIMARY KEY (application_id, key)
    );

    CREATE TABLE IF NOT EXISTS user_application_role_connections (
      application_id    TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform_name     TEXT,
      platform_username TEXT,
      metadata          TEXT NOT NULL DEFAULT '{}',
      updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (application_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS auto_moderation_rules (
      id               TEXT PRIMARY KEY,
      guild_id         TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      creator_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
      name             TEXT NOT NULL,
      event_type       INTEGER NOT NULL,
      trigger_type     INTEGER NOT NULL,
      trigger_metadata TEXT NOT NULL DEFAULT '{}',
      actions          TEXT NOT NULL DEFAULT '[]',
      enabled          INTEGER NOT NULL DEFAULT 1,
      exempt_roles     TEXT NOT NULL DEFAULT '[]',
      exempt_channels  TEXT NOT NULL DEFAULT '[]',
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_automod_rules_guild
      ON auto_moderation_rules(guild_id);

    CREATE TABLE IF NOT EXISTS scheduled_events (
      id                     TEXT PRIMARY KEY,
      guild_id               TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      channel_id             TEXT REFERENCES channels(id) ON DELETE CASCADE,
      creator_id             TEXT REFERENCES users(id) ON DELETE SET NULL,
      name                   TEXT NOT NULL,
      description            TEXT,
      scheduled_start_time   TEXT NOT NULL,
      scheduled_end_time     TEXT,
      privacy_level          INTEGER NOT NULL DEFAULT 2,
      status                 INTEGER NOT NULL DEFAULT 1,
      entity_type            INTEGER NOT NULL,
      entity_id              TEXT,
      entity_metadata        TEXT,
      image                  TEXT,
      recurrence_rule        TEXT,
      created_at             TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_events_guild
      ON scheduled_events(guild_id, id);

    CREATE TABLE IF NOT EXISTS scheduled_event_exceptions (
      id                   TEXT PRIMARY KEY,
      event_id             TEXT NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
      scheduled_start_time TEXT,
      scheduled_end_time   TEXT,
      is_canceled          INTEGER NOT NULL DEFAULT 0,
      created_at           TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_event_exceptions_event
      ON scheduled_event_exceptions(event_id, id);

    CREATE TABLE IF NOT EXISTS scheduled_event_users (
      event_id  TEXT NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
      user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (event_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS scheduled_event_exception_users (
      exception_id TEXT NOT NULL REFERENCES scheduled_event_exceptions(id) ON DELETE CASCADE,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (exception_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS soundboard_sounds (
      id         TEXT PRIMARY KEY,
      guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
      name       TEXT NOT NULL,
      volume     REAL NOT NULL DEFAULT 1.0,
      emoji_id   TEXT,
      emoji_name TEXT,
      available  INTEGER NOT NULL DEFAULT 1,
      file_path  TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_soundboard_sounds_guild
      ON soundboard_sounds(guild_id, id);

    CREATE TABLE IF NOT EXISTS sticker_packs (
      id               TEXT PRIMARY KEY,
      sku_id           TEXT NOT NULL UNIQUE REFERENCES skus(id) ON DELETE CASCADE,
      name             TEXT NOT NULL,
      description      TEXT,
      cover_sticker_id TEXT REFERENCES stickers(id) ON DELETE SET NULL,
      banner_asset_id  TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sticker_packs_sku ON sticker_packs(sku_id);

    CREATE TABLE IF NOT EXISTS stickers (
      id             TEXT PRIMARY KEY,
      guild_id       TEXT REFERENCES guilds(id) ON DELETE CASCADE,
      application_id TEXT REFERENCES applications(id) ON DELETE CASCADE,
      user_id        TEXT REFERENCES users(id) ON DELETE SET NULL,
      name           TEXT NOT NULL,
      description    TEXT,
      tags           TEXT NOT NULL,
      type           INTEGER NOT NULL DEFAULT 2,
      format_type    INTEGER NOT NULL DEFAULT 1,
      available      INTEGER NOT NULL DEFAULT 1,
      pack_id        TEXT REFERENCES sticker_packs(id) ON DELETE CASCADE,
      sort_value     INTEGER,
      asset_path     TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_stickers_guild ON stickers(guild_id, id);
    CREATE INDEX IF NOT EXISTS idx_stickers_pack ON stickers(pack_id, sort_value);

    CREATE TABLE IF NOT EXISTS guild_templates (
      code                    TEXT PRIMARY KEY,
      source_guild_id         TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      creator_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name                    TEXT NOT NULL,
      description             TEXT,
      usage_count             INTEGER NOT NULL DEFAULT 0,
      serialized_source_guild TEXT NOT NULL DEFAULT '{}',
      is_dirty                INTEGER,
      created_at              TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_guild_templates_source
      ON guild_templates(source_guild_id);

    CREATE TABLE IF NOT EXISTS stage_instances (
      id                       TEXT PRIMARY KEY,
      guild_id                 TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      channel_id               TEXT NOT NULL UNIQUE REFERENCES channels(id) ON DELETE CASCADE,
      topic                    TEXT NOT NULL,
      privacy_level            INTEGER NOT NULL DEFAULT 2,
      discoverable_disabled    INTEGER NOT NULL DEFAULT 0,
      guild_scheduled_event_id TEXT REFERENCES scheduled_events(id) ON DELETE SET NULL,
      created_at               TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_stage_instances_guild
      ON stage_instances(guild_id);

    CREATE TABLE IF NOT EXISTS lobbies (
      id                          TEXT PRIMARY KEY,
      application_id              TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      owner_id                    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      linked_channel_id           TEXT REFERENCES channels(id) ON DELETE SET NULL,
      metadata                    TEXT,
      flags                       INTEGER NOT NULL DEFAULT 0,
      override_event_webhooks_url TEXT,
      created_at                  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at                  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_lobbies_application
      ON lobbies(application_id, id);

    CREATE TABLE IF NOT EXISTS lobby_members (
      lobby_id       TEXT NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
      user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      metadata       TEXT,
      flags          INTEGER NOT NULL DEFAULT 0,
      additional_name TEXT,
      joined_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (lobby_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_lobby_members_user
      ON lobby_members(user_id, lobby_id);

    CREATE TABLE IF NOT EXISTS lobby_messages (
      id                  TEXT PRIMARY KEY,
      lobby_id            TEXT NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
      channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      author_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      application_id      TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      type                INTEGER NOT NULL DEFAULT 0,
      content             TEXT NOT NULL DEFAULT '',
      metadata            TEXT,
      moderation_metadata TEXT,
      flags               INTEGER NOT NULL DEFAULT 0,
      created_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_lobby_messages_lobby
      ON lobby_messages(lobby_id, id);

    CREATE TABLE IF NOT EXISTS subscriptions (
      id                   TEXT PRIMARY KEY,
      sku_id               TEXT NOT NULL REFERENCES skus(id) ON DELETE CASCADE,
      user_id              TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sku_ids              TEXT NOT NULL DEFAULT '[]',
      renewal_sku_ids      TEXT,
      entitlement_ids      TEXT NOT NULL DEFAULT '[]',
      current_period_start TEXT NOT NULL,
      current_period_end   TEXT NOT NULL,
      status               INTEGER NOT NULL DEFAULT 0,
      canceled_at          TEXT,
      country              TEXT,
      created_at           TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_subscriptions_sku
      ON subscriptions(sku_id, id);

    CREATE TABLE IF NOT EXISTS guild_voice_states (
      guild_id                  TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id                   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id                TEXT REFERENCES channels(id) ON DELETE CASCADE,
      session_id                TEXT NOT NULL,
      deaf                      INTEGER NOT NULL DEFAULT 0,
      mute                      INTEGER NOT NULL DEFAULT 0,
      self_deaf                 INTEGER NOT NULL DEFAULT 0,
      self_mute                 INTEGER NOT NULL DEFAULT 0,
      self_stream               INTEGER,
      self_video                INTEGER NOT NULL DEFAULT 0,
      suppress                  INTEGER NOT NULL DEFAULT 0,
      request_to_speak_timestamp TEXT,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_guild_voice_states_channel
      ON guild_voice_states(channel_id);

    CREATE TRIGGER IF NOT EXISTS trg_member_delete_voice_state
    AFTER DELETE ON guild_members
    BEGIN
      DELETE FROM guild_voice_states
      WHERE guild_id = OLD.guild_id AND user_id = OLD.user_id;
    END;

    CREATE TABLE IF NOT EXISTS guild_onboarding_settings (
      guild_id            TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
      prompts             TEXT NOT NULL DEFAULT '[]',
      default_channel_ids TEXT NOT NULL DEFAULT '[]',
      enabled             INTEGER NOT NULL DEFAULT 0,
      mode                INTEGER NOT NULL DEFAULT 0,
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS guild_widget_settings (
      guild_id   TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
      enabled    INTEGER NOT NULL DEFAULT 0,
      channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS guild_welcome_screen_settings (
      guild_id   TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
      description TEXT,
      channels    TEXT NOT NULL DEFAULT '[]',
      enabled     INTEGER NOT NULL DEFAULT 0,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS guild_presentation_settings (
      guild_id          TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
      vanity_url_code   TEXT,
      description       TEXT,
      banner            TEXT,
      splash            TEXT,
      discovery_splash  TEXT,
      features          TEXT NOT NULL DEFAULT '[]',
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)

  migrateMessageComponents(db)
  migrateMessageMentionRoles(db)
  migrateMessageCreatedAt(db)
  migrateUserGlobalName(db)
  migrateEmojiAnimated(db)
  migrateCustomReactionKeys(db)
  migrateMemberTimeout(db)
  migrateMemberPremiumSince(db)
  migrateInviteDeleteEvent(db)
  migrateAuditLogEntryTypes(db)
  migrateChannelsThreadColumns(db)
  migrateChannelsFeatureColumns(db)
  migrateGuildAfkColumns(db)
  migrateInteractionLocale(db)
  migrateInteractionCallbackType(db)
  migrateInteractionModal(db)
  migrateInteractionAutocomplete(db)
  migrateInteractionMessage(db)
  migrateInteractionTokenExpiry(db)
  migrateInteractionCallbackDeadline(db)
  migrateRestFaultSelectors(db)
  migrateReactionTypes(db)
  recoverRestFaultOutcomes(db)

  return db
}

/**
 * Runs a synchronous database operation in a SQLite transaction.
 * @param db - Database instance
 * @param operation - Operation whose writes must commit or roll back together
 * @returns The operation result
 */
export function runInTransaction<T>(
  db: Database,
  operation: () => T & (T extends PromiseLike<unknown> ? never : unknown)
): T {
  return db.transaction(() => {
    const result: unknown = operation()
    if (
      typeof result === 'object' &&
      result !== null &&
      'then' in result &&
      typeof result.then === 'function'
    ) {
      throw new TypeError('Transaction operation must be synchronous')
    }
    return result as T
  })()
}

/**
 * Closes the database connection.
 * @param db - Database instance to close
 */
export function closeDatabase(db: Database): void {
  getRestPageHolds(db).shutdown()
  getRestMemberReadHolds(db).shutdown()
  getRestFaultRuntime(db).shutdown(false)
  if (db.open) {
    db.close()
  }
}

export { type Database } from 'better-sqlite3'
