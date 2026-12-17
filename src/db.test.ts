import { describe, it, expect, afterEach } from 'vitest'
import { initializeDatabase, closeDatabase, runInTransaction } from './db'
import * as testHelpers from './test-helpers'
import BetterSqlite3 from 'better-sqlite3'
import type Database from 'better-sqlite3'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { getGuildMember, updateGuildMember } from './services/guild-members'
import { createMessage, getMessage } from './services/messages'
import { isInteractionTokenExpired } from './services/interactions'
import { findInteractionCallbackDeadlineAt } from './services/interaction-callback-deadlines'
import { prepareMemberDateFixture } from './services/test-control'
import {
  createInteraction,
  getInteractionCallbackObservation,
  handleInteractionCallback,
} from './services/interactions'

const DOMAIN_TABLE_COLUMNS: Record<string, string[]> = {
  applications: [
    'id',
    'owner_id',
    'name',
    'description',
    'verify_key',
    'flags',
  ],
  application_emojis: ['id', 'application_id', 'name', 'user_id'],
  entitlements: [
    'id',
    'application_id',
    'sku_id',
    'user_id',
    'guild_id',
    'consumed',
  ],
  entitlement_consumptions: ['entitlement_id', 'consumed_at'],
  application_role_connection_metadata: [
    'application_id',
    'key',
    'type',
    'name',
    'description',
  ],
  user_application_role_connections: [
    'application_id',
    'user_id',
    'platform_name',
    'metadata',
  ],
  auto_moderation_rules: [
    'id',
    'guild_id',
    'creator_id',
    'trigger_metadata',
    'actions',
  ],
  scheduled_events: [
    'id',
    'guild_id',
    'channel_id',
    'creator_id',
    'scheduled_start_time',
    'entity_metadata',
  ],
  scheduled_event_exceptions: [
    'id',
    'event_id',
    'scheduled_start_time',
    'is_canceled',
  ],
  scheduled_event_users: ['event_id', 'user_id'],
  scheduled_event_exception_users: ['exception_id', 'user_id'],
  soundboard_sounds: ['id', 'guild_id', 'user_id', 'name', 'volume'],
  sticker_packs: ['id', 'sku_id', 'name', 'cover_sticker_id'],
  stickers: ['id', 'guild_id', 'user_id', 'name', 'tags'],
  guild_templates: ['code', 'source_guild_id', 'creator_id', 'name'],
  stage_instances: ['id', 'guild_id', 'channel_id', 'topic'],
  lobbies: [
    'id',
    'application_id',
    'owner_id',
    'linked_channel_id',
    'metadata',
  ],
  lobby_members: ['lobby_id', 'user_id', 'metadata', 'flags'],
  lobby_messages: [
    'id',
    'lobby_id',
    'author_id',
    'content',
    'moderation_metadata',
  ],
  skus: ['id', 'application_id', 'name'],
  subscriptions: [
    'id',
    'sku_id',
    'user_id',
    'entitlement_ids',
    'current_period_start',
    'status',
  ],
  guild_voice_states: ['guild_id', 'user_id', 'channel_id', 'session_id'],
  guild_onboarding_settings: ['guild_id', 'prompts', 'default_channel_ids'],
  guild_widget_settings: ['guild_id', 'enabled', 'channel_id'],
  guild_welcome_screen_settings: ['guild_id', 'description', 'channels'],
  guild_presentation_settings: [
    'guild_id',
    'vanity_url_code',
    'description',
    'features',
  ],
}

const DOMAIN_INDEXES = [
  'idx_applications_owner',
  'idx_application_emojis_application',
  'idx_entitlements_application',
  'idx_entitlements_owner_user',
  'idx_automod_rules_guild',
  'idx_scheduled_events_guild',
  'idx_scheduled_event_exceptions_event',
  'idx_soundboard_sounds_guild',
  'idx_sticker_packs_sku',
  'idx_stickers_guild',
  'idx_guild_templates_source',
  'idx_stage_instances_guild',
  'idx_lobbies_application',
  'idx_lobby_members_user',
  'idx_lobby_messages_lobby',
  'idx_subscriptions_sku',
  'idx_guild_voice_states_channel',
]

const DOMAIN_FOREIGN_KEYS: Record<
  string,
  { from: string; on_delete: string; table: string }[]
> = {
  applications: [{ from: 'owner_id', on_delete: 'CASCADE', table: 'users' }],
  skus: [
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
  ],
  application_emojis: [
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
    { from: 'user_id', on_delete: 'SET NULL', table: 'users' },
  ],
  entitlements: [
    { from: 'sku_id', on_delete: 'CASCADE', table: 'skus' },
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
  ],
  entitlement_consumptions: [
    { from: 'entitlement_id', on_delete: 'CASCADE', table: 'entitlements' },
  ],
  application_role_connection_metadata: [
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
  ],
  user_application_role_connections: [
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
  ],
  auto_moderation_rules: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
  ],
  scheduled_events: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
    { from: 'channel_id', on_delete: 'CASCADE', table: 'channels' },
  ],
  scheduled_event_exceptions: [
    { from: 'event_id', on_delete: 'CASCADE', table: 'scheduled_events' },
  ],
  scheduled_event_users: [
    { from: 'event_id', on_delete: 'CASCADE', table: 'scheduled_events' },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
  ],
  scheduled_event_exception_users: [
    {
      from: 'exception_id',
      on_delete: 'CASCADE',
      table: 'scheduled_event_exceptions',
    },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
  ],
  soundboard_sounds: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
  ],
  sticker_packs: [
    { from: 'sku_id', on_delete: 'CASCADE', table: 'skus' },
    { from: 'cover_sticker_id', on_delete: 'SET NULL', table: 'stickers' },
  ],
  stickers: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
    { from: 'pack_id', on_delete: 'CASCADE', table: 'sticker_packs' },
  ],
  guild_templates: [
    { from: 'source_guild_id', on_delete: 'CASCADE', table: 'guilds' },
    { from: 'creator_id', on_delete: 'CASCADE', table: 'users' },
  ],
  stage_instances: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
    { from: 'channel_id', on_delete: 'CASCADE', table: 'channels' },
  ],
  lobbies: [
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
    { from: 'owner_id', on_delete: 'CASCADE', table: 'users' },
    { from: 'linked_channel_id', on_delete: 'SET NULL', table: 'channels' },
  ],
  lobby_members: [
    { from: 'lobby_id', on_delete: 'CASCADE', table: 'lobbies' },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
  ],
  lobby_messages: [
    { from: 'lobby_id', on_delete: 'CASCADE', table: 'lobbies' },
    { from: 'channel_id', on_delete: 'CASCADE', table: 'channels' },
    { from: 'author_id', on_delete: 'CASCADE', table: 'users' },
    { from: 'application_id', on_delete: 'CASCADE', table: 'applications' },
  ],
  subscriptions: [
    { from: 'sku_id', on_delete: 'CASCADE', table: 'skus' },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
  ],
  guild_voice_states: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
    { from: 'user_id', on_delete: 'CASCADE', table: 'users' },
    { from: 'channel_id', on_delete: 'CASCADE', table: 'channels' },
  ],
  guild_onboarding_settings: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
  ],
  guild_widget_settings: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
    { from: 'channel_id', on_delete: 'SET NULL', table: 'channels' },
  ],
  guild_welcome_screen_settings: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
  ],
  guild_presentation_settings: [
    { from: 'guild_id', on_delete: 'CASCADE', table: 'guilds' },
  ],
}

function expectDomainSchema(db: Database.Database): void {
  for (const [table, expectedColumns] of Object.entries(DOMAIN_TABLE_COLUMNS)) {
    const columns = (
      db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    ).map(({ name }) => name)
    expect(columns, `${table} columns`).toEqual(
      expect.arrayContaining(expectedColumns)
    )
  }

  const indexes = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as {
      name: string
    }[]
  ).map(({ name }) => name)
  expect(indexes).toEqual(expect.arrayContaining(DOMAIN_INDEXES))

  for (const [table, expectedForeignKeys] of Object.entries(
    DOMAIN_FOREIGN_KEYS
  )) {
    const foreignKeys = db
      .prepare(`PRAGMA foreign_key_list(${table})`)
      .all() as { table: string; from: string; on_delete: string }[]
    for (const expectedForeignKey of expectedForeignKeys) {
      expect(foreignKeys, `${table}.${expectedForeignKey.from}`).toContainEqual(
        expect.objectContaining(expectedForeignKey)
      )
    }
  }
}

function seedDomainRoots(db: Database.Database): {
  applicationId: string
  channelId: string
  guildId: string
  ownerId: string
  skuId: string
  userId: string
} {
  const ownerId = 'domain-owner'
  const userId = 'domain-member'
  const guildId = 'domain-guild'
  const channelId = 'domain-channel'
  const applicationId = 'domain-application'
  const skuId = 'domain-sku'
  db.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(
    ownerId,
    'Owner'
  )
  db.prepare('INSERT INTO users (id, username) VALUES (?, ?)').run(
    userId,
    'Member'
  )
  db.prepare(
    'INSERT INTO bots (token, user_id, username) VALUES (?, ?, ?)'
  ).run('Bot domain', ownerId, 'OwnerBot')
  db.prepare(
    'INSERT INTO guilds (id, name, owner_id, bot_token) VALUES (?, ?, ?, ?)'
  ).run(guildId, 'Domain Guild', ownerId, 'Bot domain')
  db.prepare('INSERT INTO channels (id, guild_id, name) VALUES (?, ?, ?)').run(
    channelId,
    guildId,
    'domain'
  )
  db.prepare(
    `INSERT INTO applications (id, owner_id, name, verify_key)
     VALUES (?, ?, ?, ?)`
  ).run(applicationId, ownerId, 'Domain App', 'verify-key')
  db.prepare(
    'INSERT INTO skus (id, application_id, name, slug) VALUES (?, ?, ?, ?)'
  ).run(skuId, applicationId, 'Domain SKU', 'domain-sku')
  return { applicationId, channelId, guildId, ownerId, skuId, userId }
}

describe('initializeDatabase', () => {
  let db: Database.Database

  afterEach(() => {
    closeDatabase(db)
  })

  it('initializes an in-memory database', () => {
    db = initializeDatabase(':memory:')
    expect(db).toBeDefined()
  })

  it('sets journal_mode (in-memory DB uses memory mode)', () => {
    db = initializeDatabase(':memory:')
    const result = db.prepare('PRAGMA journal_mode').get() as {
      journal_mode: string
    }
    // In-memory DB does not support WAL, so it falls back to memory mode
    expect(['wal', 'memory']).toContain(result.journal_mode)
  })

  it('enables foreign key constraints', () => {
    db = initializeDatabase(':memory:')
    const result = db.prepare('PRAGMA foreign_keys').get() as {
      foreign_keys: number
    }
    expect(result.foreign_keys).toBe(1)
  })

  it('creates all expected tables', () => {
    db = initializeDatabase(':memory:')
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      )
      .all() as { name: string }[]
    const tableNames = tables.map((t) => t.name)

    const expectedTables = [
      'attachments',
      'bots',
      'channels',
      'embeds',
      'guild_members',
      'guilds',
      'messages',
      'oauth2_access_tokens',
      'oauth2_auth_codes',
      'oauth2_clients',
      'pins',
      'reactions',
      'roles',
      'users',
      'webhooks',
    ]

    for (const table of expectedTables) {
      expect(tableNames).toContain(table)
    }
  })

  it('bots table has the correct schema', () => {
    db = initializeDatabase(':memory:')
    const info = db.prepare('PRAGMA table_info(bots)').all() as {
      name: string
    }[]
    const columnNames = info.map((c) => c.name)
    expect(columnNames).toContain('token')
    expect(columnNames).toContain('user_id')
    expect(columnNames).toContain('username')
  })

  it('migrates legacy memberships and persists timeout set/change/clear on reopening', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-member-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      db = initializeDatabase(dbPath)
      const token = testHelpers.seedBot(db)
      const guildId = testHelpers.seedGuild(db, token)
      const userId = testHelpers.seedMember(db, guildId)
      const roleId = testHelpers.seedRole(db, guildId)
      updateGuildMember(db, guildId, userId, {
        nick: 'Legacy Nick',
        roles: [roleId],
        mute: true,
      })
      db.exec(
        'ALTER TABLE guild_members DROP COLUMN communication_disabled_until'
      )
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      const original = getGuildMember(db, guildId, userId)
      expect(original).toMatchObject({
        communication_disabled_until: null,
        nick: 'Legacy Nick',
        roles: [roleId],
        mute: true,
      })
      for (const deadline of [
        '2026-10-04T12:00:00.000000+00:00',
        '2026-10-05T12:00:00.000000+00:00',
        null,
      ]) {
        updateGuildMember(db, guildId, userId, {
          communication_disabled_until: deadline,
        })
        closeDatabase(db)
        db = initializeDatabase(dbPath)
        expect(getGuildMember(db, guildId, userId)).toEqual({
          ...original,
          communication_disabled_until: deadline,
        })
      }
      expect(
        (
          db.prepare('PRAGMA table_info(guild_members)').all() as {
            name: string
          }[]
        ).filter((column) => column.name === 'communication_disabled_until')
      ).toHaveLength(1)
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy memberships and persists boost date set/change/clear on reopening', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-premium-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      db = initializeDatabase(dbPath)
      const token = testHelpers.seedBot(db)
      const guildId = testHelpers.seedGuild(db, token)
      const userId = testHelpers.seedMember(db, guildId)
      const roleId = testHelpers.seedRole(db, guildId)
      updateGuildMember(db, guildId, userId, {
        nick: 'Legacy',
        roles: [roleId],
        mute: true,
      })
      db.exec('ALTER TABLE guild_members DROP COLUMN premium_since')
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      const original = getGuildMember(db, guildId, userId)
      expect(original).toMatchObject({
        premium_since: null,
        nick: 'Legacy',
        roles: [roleId],
        mute: true,
      })
      for (const date of [
        '2020-01-01T00:00:00.000000+00:00',
        '2021-01-01T00:00:00.123000+00:00',
        null,
      ]) {
        prepareMemberDateFixture(db, guildId, userId, {
          premium_since: date,
        })
        closeDatabase(db)
        db = initializeDatabase(dbPath)
        expect(getGuildMember(db, guildId, userId)).toEqual({
          ...original,
          premium_since: date,
        })
      }
      expect(
        (
          db.prepare('PRAGMA table_info(guild_members)').all() as {
            name: string
          }[]
        ).filter((column) => column.name === 'premium_since')
      ).toHaveLength(1)
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy audit entries to support other action types', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-audit-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      db = initializeDatabase(dbPath)
      const token = testHelpers.seedBot(db)
      const guildId = testHelpers.seedGuild(db, token)
      db.exec(`
        DROP TABLE guild_audit_log_entries;
        CREATE TABLE guild_audit_log_entries (
          id         TEXT PRIMARY KEY,
          guild_id   TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
          user_id    TEXT NOT NULL,
          target_id  TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          count      TEXT NOT NULL
        );
        CREATE INDEX guild_audit_log_entries_guild
          ON guild_audit_log_entries(guild_id);
      `)
      db.prepare(
        'INSERT INTO guild_audit_log_entries VALUES (?, ?, ?, ?, ?, ?)'
      ).run('500', guildId, '1', '2', '3', '4')
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      expect(db.prepare('SELECT * FROM guild_audit_log_entries').all()).toEqual(
        [
          {
            id: '500',
            guild_id: guildId,
            user_id: '1',
            target_id: '2',
            channel_id: '3',
            count: '4',
            action_type: 72,
            reason: null,
            changes: null,
          },
        ]
      )
      db.prepare(
        'INSERT INTO guild_audit_log_entries (id, guild_id, user_id, action_type) VALUES (?, ?, ?, 42)'
      ).run('501', guildId, '1')
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'guild_audit_log_entries_guild'"
          )
          .all()
      ).toHaveLength(1)
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy invites to emit INVITE_DELETE on exhaustion by default', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-invite-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      db = initializeDatabase(dbPath)
      const token = testHelpers.seedBot(db)
      const guildId = testHelpers.seedGuild(db, token)
      const channelId = testHelpers.seedChannel(db, guildId)
      testHelpers.seedInvite(db, channelId, guildId, null, 'legacy01')
      db.exec('ALTER TABLE invites DROP COLUMN delete_event_on_exhaustion')
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      expect(
        db
          .prepare(
            'SELECT delete_event_on_exhaustion AS flag FROM invites WHERE code = ?'
          )
          .get('legacy01')
      ).toEqual({ flag: 1 })
      expect(
        (
          db.prepare('PRAGMA table_info(invites)').all() as { name: string }[]
        ).filter((column) => column.name === 'delete_event_on_exhaustion')
      ).toHaveLength(1)
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy user profiles and preserves global names on reopening', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-user-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = new BetterSqlite3(dbPath)
      legacy.exec(`
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          discriminator TEXT NOT NULL DEFAULT '0',
          avatar TEXT,
          bot INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO users (id, username) VALUES ('1', 'Legacy User');
      `)
      legacy.close()
      db = initializeDatabase(dbPath)
      expect(
        db
          .prepare('SELECT username, global_name FROM users WHERE id = ?')
          .get('1')
      ).toEqual({ username: 'Legacy User', global_name: null })
      db.prepare('UPDATE users SET global_name = ? WHERE id = ?').run(
        'Saved Name',
        '1'
      )
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      expect(
        db.prepare('SELECT global_name FROM users WHERE id = ?').get('1')
      ).toEqual({ global_name: 'Saved Name' })
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy emojis to a non-animated flag on reopening', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-emoji-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = new BetterSqlite3(dbPath)
      legacy.exec(`
        CREATE TABLE emojis (
          id TEXT PRIMARY KEY,
          guild_id TEXT NOT NULL,
          name TEXT NOT NULL,
          user_id TEXT,
          roles TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO emojis (id, guild_id, name) VALUES ('1', '2', 'legacy');
      `)
      legacy.close()
      db = initializeDatabase(dbPath)
      expect(
        db.prepare('SELECT name, animated FROM emojis WHERE id = ?').get('1')
      ).toEqual({ name: 'legacy', animated: 0 })
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rewrites legacy custom reaction keys to stable IDs and merges duplicates', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-reaction-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      db = initializeDatabase(dbPath)
      const token = testHelpers.seedBot(db, 'Bot legacy-reactions')
      const guild = testHelpers.seedGuild(db, token)
      const channel = testHelpers.seedChannel(db, guild)
      const message = testHelpers.seedMessage(
        db,
        channel,
        '111111111111111111',
        token
      )
      const insert = db.prepare(
        'INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)'
      )
      for (const [user, emoji] of [
        ['1', 'party:123'],
        ['1', 'a:fiesta:123'],
        ['2', 'a:fiesta:123'],
        ['1', '🐝'],
        ['1', 'custom:456'],
        ['1', 'Custom:789'],
        ['2', 'CUSTOM:456'],
      ]) {
        insert.run(message, user, emoji)
      }
      closeDatabase(db)
      db = initializeDatabase(dbPath)
      expect(
        db
          .prepare(
            'SELECT user_id, emoji FROM reactions ORDER BY user_id, emoji'
          )
          .all()
      ).toEqual([
        { user_id: '1', emoji: 'custom:123' },
        { user_id: '1', emoji: 'custom:456' },
        { user_id: '1', emoji: 'custom:789' },
        { user_id: '1', emoji: '🐝' },
        { user_id: '2', emoji: 'custom:123' },
        { user_id: '2', emoji: 'custom:456' },
      ])
    } finally {
      closeDatabase(db)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates thread columns onto a legacy channels table that predates thread support', () => {
    // Simulate a database file created before thread support: a `channels`
    // table without any of the thread-related columns.
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = new BetterSqlite3(dbPath)
      legacy.exec(`
        CREATE TABLE channels (
          id       TEXT PRIMARY KEY,
          guild_id TEXT,
          type     INTEGER NOT NULL DEFAULT 0,
          name     TEXT
        );
      `)
      legacy.close()

      // Reopening through initializeDatabase must add the missing columns.
      db = initializeDatabase(dbPath)
      const columnNames = (
        db.prepare('PRAGMA table_info(channels)').all() as { name: string }[]
      ).map((c) => c.name)

      for (const column of [
        'owner_id',
        'archived',
        'auto_archive_duration',
        'locked',
        'invitable',
        'archive_timestamp',
      ]) {
        expect(columnNames).toContain(column)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy messages to no role mentions and keeps later ones on reopening', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      db = initializeDatabase(dbPath)
      const token = testHelpers.seedBot(db)
      const guild = testHelpers.seedGuild(db, token)
      const channel = testHelpers.seedChannel(db, guild)
      const { user_id: author } = db
        .prepare('SELECT user_id FROM bots WHERE token = ?')
        .get(token) as { user_id: string }
      const oldId = testHelpers.seedMessage(db, channel, author, token, '<@&1>')
      db.exec('ALTER TABLE messages DROP COLUMN mention_roles')
      db.close()

      db = initializeDatabase(dbPath)
      expect(getMessage(db, oldId, '')).toMatchObject({
        content: '<@&1>',
        mention_roles: [],
      })
      const newId = '1513052391153471489'
      createMessage(
        db,
        {
          messageId: newId,
          channelId: channel,
          authorId: author,
          authorToken: token,
          content: '<@&1>',
          mentionRoles: ['1'],
        },
        ''
      )
      db.close()

      db = initializeDatabase(dbPath)
      expect(getMessage(db, oldId, '')?.mention_roles).toEqual([])
      expect(getMessage(db, newId, '')?.mention_roles).toEqual(['1'])
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates legacy reactions to normal memberships that allow a burst twin', () => {
    // A database created before burst support: one membership per
    // message/user/emoji with no reaction type.
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-db-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      initializeDatabase(dbPath).close()
      const legacy = new BetterSqlite3(dbPath)
      legacy.exec(`
        PRAGMA foreign_keys = OFF;
        INSERT INTO messages (id, channel_id, author_id, content)
          VALUES ('m1', 'c1', 'u2', 'legacy');
        DROP TABLE reactions;
        CREATE TABLE reactions (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          user_id    TEXT NOT NULL,
          emoji      TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (message_id, user_id, emoji)
        );
        INSERT INTO reactions (id, message_id, user_id, emoji, created_at)
          VALUES (7, 'm1', 'u1', '🐝', '2024-01-01 00:00:00'),
                 (8, 'm1', 'u1', 'party:123456789012345678',
                  '2024-01-01 00:00:01');
      `)
      legacy.close()

      // Both legacy migrations apply: the custom key becomes stable and every
      // row becomes a normal membership.
      db = initializeDatabase(dbPath)
      expect(
        db
          .prepare(
            'SELECT id, user_id, emoji, type, burst_colors, created_at FROM reactions ORDER BY id'
          )
          .all()
      ).toEqual([
        {
          id: 7,
          user_id: 'u1',
          emoji: '🐝',
          type: 0,
          burst_colors: '[]',
          created_at: '2024-01-01 00:00:00',
        },
        {
          id: 8,
          user_id: 'u1',
          emoji: 'custom:123456789012345678',
          type: 0,
          burst_colors: '[]',
          created_at: '2024-01-01 00:00:01',
        },
      ])
      db.prepare('DELETE FROM reactions WHERE id = 8').run()
      const insert = db.prepare(
        'INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, type) VALUES (?, ?, ?, ?)'
      )
      expect(insert.run('m1', 'u1', '🐝', 1).changes).toBe(1)
      expect(insert.run('m1', 'u1', '🐝', 1).changes).toBe(0)
      expect(() =>
        db
          .prepare(
            'INSERT INTO reactions (message_id, user_id, emoji, type) VALUES (?, ?, ?, ?)'
          )
          .run('m1', 'u1', '🐝', 2)
      ).toThrow(/CHECK/)
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_reactions_message'"
          )
          .get()
      ).toBeDefined()
      db.close()

      // Reopening is idempotent and keeps both memberships.
      db = initializeDatabase(dbPath)
      expect(
        db.prepare('SELECT type FROM reactions ORDER BY id').all()
      ).toEqual([{ type: 0 }, { type: 1 }])
      db.prepare('DELETE FROM messages').run()
      expect(db.prepare('SELECT * FROM reactions').all()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates guild AFK and voice channel columns onto a legacy database', () => {
    // Simulate a database file created before voice settings existed.
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-db-'))
    const dbPath = path.join(dir, 'legacy-voice.db')
    try {
      const legacy = new BetterSqlite3(dbPath)
      legacy.exec(`
        CREATE TABLE bots (token TEXT PRIMARY KEY, user_id TEXT NOT NULL,
          username TEXT NOT NULL, discriminator TEXT NOT NULL DEFAULT '0');
        CREATE TABLE guilds (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT,
          owner_id TEXT NOT NULL,
          bot_token TEXT NOT NULL REFERENCES bots(token) ON DELETE CASCADE,
          verification_level INTEGER NOT NULL DEFAULT 0,
          default_message_notifications INTEGER NOT NULL DEFAULT 0,
          explicit_content_filter INTEGER NOT NULL DEFAULT 0,
          premium_tier INTEGER NOT NULL DEFAULT 0,
          preferred_locale TEXT NOT NULL DEFAULT 'en-US',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          guild_id TEXT REFERENCES guilds(id) ON DELETE CASCADE,
          type INTEGER NOT NULL DEFAULT 0, name TEXT
        );
        INSERT INTO bots (token, user_id, username) VALUES ('Bot legacy', '1', 'B');
        INSERT INTO guilds (id, name, owner_id, bot_token)
          VALUES ('10', 'Legacy', '1', 'Bot legacy');
        INSERT INTO channels (id, guild_id, type, name)
          VALUES ('20', '10', 2, 'voice'), ('21', '10', 2, 'afk');
      `)
      legacy.close()

      db = initializeDatabase(dbPath)
      const columns = (table: string) =>
        (
          db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
        ).map((column) => column.name)
      expect(columns('guilds')).toEqual(
        expect.arrayContaining(['afk_channel_id', 'afk_timeout', 'bot_present'])
      )
      expect(columns('channels')).toEqual(
        expect.arrayContaining([
          'bitrate',
          'user_limit',
          'rtc_region',
          'video_quality_mode',
        ])
      )
      expect(
        db.prepare('SELECT afk_channel_id, afk_timeout FROM guilds').get()
      ).toEqual({ afk_channel_id: null, afk_timeout: 300 })
      // Guilds that predate the column keep their bot attached.
      expect(db.prepare('SELECT bot_present FROM guilds').get()).toEqual({
        bot_present: 1,
      })

      // Deleting the AFK channel clears the reference; deleting the guild
      // still cascades through channels without foreign-key violations.
      db.prepare(
        "UPDATE guilds SET afk_channel_id = '21' WHERE id = '10'"
      ).run()
      db.prepare("DELETE FROM channels WHERE id = '21'").run()
      expect(
        db.prepare('SELECT afk_channel_id FROM guilds WHERE id = ?').get('10')
      ).toEqual({ afk_channel_id: null })
      db.prepare(
        "UPDATE guilds SET afk_channel_id = '20' WHERE id = '10'"
      ).run()
      db.prepare("DELETE FROM guilds WHERE id = '10'").run()
      expect(db.prepare('SELECT COUNT(*) AS n FROM channels').get()).toEqual({
        n: 0,
      })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      closeDatabase(db)

      // Reopening is idempotent and keeps the migrated schema.
      db = initializeDatabase(dbPath)
      expect(columns('guilds')).toContain('afk_timeout')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates the voice_status column and poll/recipient tables', () => {
    const db = initializeDatabase(':memory:')

    const channelCols = (
      db.prepare('PRAGMA table_info(channels)').all() as { name: string }[]
    ).map((c) => c.name)
    expect(channelCols).toContain('voice_status')

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[]
    ).map((t) => t.name)
    expect(tables).toContain('channel_recipients')
    expect(tables).toContain('polls')
    expect(tables).toContain('poll_answers')
    expect(tables).toContain('poll_votes')

    db.close()
  })
})

describe('application commands / interactions tables', () => {
  it('creates the application_commands table', () => {
    const db = initializeDatabase(':memory:')
    const columns = db
      .prepare('PRAGMA table_info(application_commands)')
      .all() as { name: string }[]
    const names = columns.map((c) => c.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'application_id',
        'guild_id',
        'type',
        'name',
        'description',
        'options',
        'default_member_permissions',
        'dm_permission',
        'nsfw',
        'version',
        'created_at',
      ])
    )
    db.close()
  })

  it('upgrades an old application cleanup trigger to cover application-level permissions', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-trigger-'))
    const file = path.join(dir, 'old.db')
    try {
      const first = initializeDatabase(file)
      first.exec(`
        DROP TRIGGER trg_applications_delete_legacy_state;
        CREATE TRIGGER trg_applications_delete_legacy_state
          AFTER DELETE ON applications
          BEGIN
            DELETE FROM application_command_permissions
              WHERE application_id = OLD.id;
            DELETE FROM application_commands WHERE application_id = OLD.id;
            DELETE FROM interactions WHERE application_id = OLD.id;
          END;`)
      first.close()

      const db = initializeDatabase(file)
      const { guildId, applicationId } = seedDomainRoots(db)
      db.prepare(
        `INSERT INTO application_level_command_permissions
           (application_id, guild_id) VALUES (?, ?)`
      ).run(applicationId, guildId)
      db.prepare('DELETE FROM applications WHERE id = ?').run(applicationId)
      expect(
        db
          .prepare('SELECT COUNT(*) FROM application_level_command_permissions')
          .pluck()
          .get()
      ).toBe(0)
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('creates the application_level_command_permissions table', () => {
    const db = initializeDatabase(':memory:')
    const columns = db
      .prepare('PRAGMA table_info(application_level_command_permissions)')
      .all() as { name: string }[]
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'application_id',
        'guild_id',
        'permissions',
        'created_at',
      ])
    )
    db.close()
  })

  it('creates the application_command_permissions table', () => {
    const db = initializeDatabase(':memory:')
    const columns = db
      .prepare('PRAGMA table_info(application_command_permissions)')
      .all() as { name: string }[]
    const names = columns.map((c) => c.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'application_id',
        'guild_id',
        'command_id',
        'permissions',
        'created_at',
      ])
    )
    db.close()
  })

  it('creates the interactions table', () => {
    const db = initializeDatabase(':memory:')
    const columns = db.prepare('PRAGMA table_info(interactions)').all() as {
      name: string
    }[]
    const names = columns.map((c) => c.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'application_id',
        'token',
        'type',
        'locale',
        'guild_id',
        'channel_id',
        'command_id',
        'data',
        'user_id',
        'member_json',
        'responded',
        'initial_callback_type',
        'initial_response_message_id',
        'created_at',
      ])
    )
    db.close()
  })

  it('migrates legacy interactions with a stable locale and preserves responses', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-interaction-locale-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = initializeDatabase(dbPath)
      legacy.exec('ALTER TABLE interactions DROP COLUMN locale')
      legacy
        .prepare(
          `INSERT INTO interactions
           (id, application_id, token, type, data, user_id, responded, initial_response_message_id)
         VALUES ('legacy', 'app', 'token', 2, '{"options":[]}', 'user', 1, 'response')`
        )
        .run()
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      expect(
        migrated
          .prepare('SELECT * FROM interactions WHERE id = ?')
          .get('legacy')
      ).toMatchObject({
        locale: 'en-US',
        data: '{"options":[]}',
        responded: 1,
        initial_response_message_id: 'response',
      })
      migrated
        .prepare("UPDATE interactions SET locale = 'pl' WHERE id = 'legacy'")
        .run()
      migrated
        .prepare(
          "INSERT INTO interactions (id, application_id, token, type, user_id) VALUES ('old-caller', 'app', 'other-token', 2, 'user')"
        )
        .run()
      expect(
        migrated
          .prepare("SELECT locale FROM interactions WHERE id = 'old-caller'")
          .pluck()
          .get()
      ).toBe('en-US')
      migrated.close()

      const reopened = initializeDatabase(dbPath)
      expect(
        reopened
          .prepare("SELECT locale FROM interactions WHERE id = 'legacy'")
          .pluck()
          .get()
      ).toBe('pl')
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds the token expiry column to legacy interactions using created_at', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-interaction-expiry-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = initializeDatabase(dbPath)
      legacy.exec('ALTER TABLE interactions DROP COLUMN token_expires_at')
      const insert = legacy.prepare(
        `INSERT INTO interactions (id, application_id, token, type, user_id, created_at)
         VALUES (?, 'app', ?, 2, 'user', datetime('now', ?))`
      )
      insert.run('fresh', 'fresh-token', '-1 minutes')
      insert.run('stale', 'stale-token', '-16 minutes')
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      expect(
        migrated
          .prepare('SELECT id, token_expires_at FROM interactions ORDER BY id')
          .all()
      ).toEqual([
        { id: 'fresh', token_expires_at: null },
        { id: 'stale', token_expires_at: null },
      ])
      expect(isInteractionTokenExpired(migrated, 'app', 'fresh-token')).toBe(
        false
      )
      expect(isInteractionTokenExpired(migrated, 'app', 'stale-token')).toBe(
        true
      )
      migrated.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds the callback deadline columns to legacy interactions, which never have a deadline', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-interaction-late-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = initializeDatabase(dbPath)
      for (const column of [
        'created_at_ms',
        'deadline_control_id',
        'rejected_reason',
        'rejected_at',
      ])
        legacy.exec(`ALTER TABLE interactions DROP COLUMN ${column}`)
      legacy
        .prepare(
          `INSERT INTO interactions (id, application_id, token, type, user_id)
           VALUES ('old', 'app', 'old-token', 2, 'user')`
        )
        .run()
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      expect(
        migrated
          .prepare(
            'SELECT created_at_ms, rejected_reason, rejected_at FROM interactions'
          )
          .get()
      ).toEqual({
        created_at_ms: null,
        rejected_reason: null,
        rejected_at: null,
      })
      expect(
        findInteractionCallbackDeadlineAt(migrated, {
          created_at_ms: null,
          deadline_control_id: 'control',
        })
      ).toBeNull()
      migrated.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds the modal column to legacy interactions without touching their callbacks', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-interaction-modal-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = initializeDatabase(dbPath)
      legacy.exec('ALTER TABLE interactions DROP COLUMN modal_json')
      legacy
        .prepare(
          `INSERT INTO interactions (id, application_id, token, type, user_id, responded, initial_callback_type)
         VALUES ('shown', 'app', 'shown-token', 2, 'user', 1, 9)`
        )
        .run()
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      expect(
        getInteractionCallbackObservation(
          migrated,
          'shown',
          'app',
          'shown-token'
        )
      ).toEqual({
        interaction_id: 'shown',
        application_id: 'app',
        responded: true,
        initial_callback_type: 9,
      })
      migrated.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds the autocomplete columns to legacy interactions and keeps them across reopen', () => {
    const dir = mkdtempSync(
      path.join(tmpdir(), 'fauxcord-interaction-autocomplete-')
    )
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = initializeDatabase(dbPath)
      legacy.exec('ALTER TABLE interactions DROP COLUMN choices_json')
      legacy.exec('ALTER TABLE interactions DROP COLUMN rejected_callback_type')
      legacy
        .prepare(
          `INSERT INTO interactions (id, application_id, token, type, user_id, responded, initial_callback_type)
         VALUES ('answered', 'app', 'answered-token', 4, 'user', 1, 8)`
        )
        .run()
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      // A result recorded before choices were stored reads as empty.
      expect(
        getInteractionCallbackObservation(
          migrated,
          'answered',
          'app',
          'answered-token'
        )
      ).toEqual({
        interaction_id: 'answered',
        application_id: 'app',
        responded: true,
        initial_callback_type: 8,
        choices: [],
      })
      migrated
        .prepare(
          `INSERT INTO interactions (id, application_id, token, type, user_id, rejected_callback_type)
         VALUES ('refused', 'app', 'refused-token', 4, 'user', 4)`
        )
        .run()
      migrated.close()

      const reopened = initializeDatabase(dbPath)
      expect(
        getInteractionCallbackObservation(
          reopened,
          'refused',
          'app',
          'refused-token'
        )
      ).toEqual({
        interaction_id: 'refused',
        application_id: 'app',
        responded: false,
        initial_callback_type: null,
        rejected_callback_type: 4,
      })
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates without inventing historical types and durably records new callbacks', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-callback-type-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = initializeDatabase(dbPath)
      legacy.exec('ALTER TABLE interactions DROP COLUMN initial_callback_type')
      legacy
        .prepare(
          `INSERT INTO interactions (id, application_id, token, type, user_id, responded)
         VALUES ('acknowledged', 'app', 'old-token', 2, 'user', 1),
                ('pending', 'app', 'pending-token', 2, 'user', 0)`
        )
        .run()
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      expect(
        getInteractionCallbackObservation(
          migrated,
          'acknowledged',
          'app',
          'old-token'
        )
      ).toEqual({
        interaction_id: 'acknowledged',
        application_id: 'app',
        responded: true,
        initial_callback_type: null,
      })
      expect(
        handleInteractionCallback(
          migrated,
          'acknowledged',
          'old-token',
          { type: 4 },
          'http://localhost'
        )
      ).toEqual({ ok: false, reason: 'already_responded' })
      expect(
        getInteractionCallbackObservation(
          migrated,
          'pending',
          'app',
          'pending-token'
        )
      ).toMatchObject({
        responded: false,
        initial_callback_type: null,
      })
      migrated
        .prepare(
          "INSERT INTO users (id, username, discriminator, bot) VALUES ('app', 'Bot', '0', 1), ('user', 'Caller', '0', 0)"
        )
        .run()
      migrated
        .prepare("INSERT INTO channels (id, type) VALUES ('channel', 0)")
        .run()
      for (const type of [4, 5]) {
        createInteraction(migrated, {
          interactionId: `new-${type}`,
          applicationId: 'app',
          token: `new-token-${type}`,
          type: 2,
          channelId: 'channel',
          userId: 'user',
        })
        expect(
          handleInteractionCallback(
            migrated,
            `new-${type}`,
            `new-token-${type}`,
            { type },
            'http://localhost'
          )
        ).toMatchObject({ ok: true })
      }
      migrated.close()

      const reopened = initializeDatabase(dbPath)
      try {
        for (const type of [4, 5]) {
          expect(
            getInteractionCallbackObservation(
              reopened,
              `new-${type}`,
              'app',
              `new-token-${type}`
            )
          ).toMatchObject({ responded: true, initial_callback_type: type })
        }
        expect(
          getInteractionCallbackObservation(
            reopened,
            'acknowledged',
            'app',
            'old-token'
          )
        ).toMatchObject({ responded: true, initial_callback_type: null })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces UNIQUE(application_id, guild_id, type, name) on application_commands', () => {
    const db = initializeDatabase(':memory:')
    db.prepare(
      `INSERT INTO application_commands (id, application_id, type, name, version)
       VALUES ('1', 'app1', 1, 'ping', 'v1')`
    ).run()
    expect(() =>
      db
        .prepare(
          `INSERT INTO application_commands (id, application_id, type, name, version)
           VALUES ('2', 'app1', 1, 'ping', 'v1')`
        )
        .run()
    ).toThrow()
    db.close()
  })
})

describe('full Discord v10 persistence migration', () => {
  it('creates every domain table, column, index, and foreign key in a fresh database', () => {
    const db = initializeDatabase(':memory:')

    expectDomainSchema(db)

    db.close()
  })

  it('adds the domain schema while preserving a database from the previous schema', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fauxcord-legacy-domain-'))
    const dbPath = path.join(dir, 'legacy.db')
    try {
      const legacy = new BetterSqlite3(dbPath)
      legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE bots (
          token TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          username TEXT NOT NULL DEFAULT 'MockBot',
          discriminator TEXT NOT NULL DEFAULT '0',
          bot INTEGER NOT NULL DEFAULT 1,
          avatar TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          discriminator TEXT NOT NULL DEFAULT '0',
          avatar TEXT,
          bot INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE guilds (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          icon TEXT,
          owner_id TEXT NOT NULL,
          bot_token TEXT NOT NULL REFERENCES bots(token) ON DELETE CASCADE,
          verification_level INTEGER NOT NULL DEFAULT 0,
          default_message_notifications INTEGER NOT NULL DEFAULT 0,
          explicit_content_filter INTEGER NOT NULL DEFAULT 0,
          premium_tier INTEGER NOT NULL DEFAULT 0,
          preferred_locale TEXT NOT NULL DEFAULT 'en-US',
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          guild_id TEXT REFERENCES guilds(id) ON DELETE CASCADE,
          type INTEGER NOT NULL DEFAULT 0,
          name TEXT
        );
        INSERT INTO users (id, username) VALUES ('legacy-owner', 'Legacy');
        INSERT INTO bots (token, user_id) VALUES ('Bot legacy', 'legacy-owner');
        INSERT INTO guilds (id, name, owner_id, bot_token)
          VALUES ('legacy-guild', 'Legacy Guild', 'legacy-owner', 'Bot legacy');
        INSERT INTO channels (id, guild_id, name)
          VALUES ('legacy-channel', 'legacy-guild', 'general');
      `)
      legacy.close()

      const migrated = initializeDatabase(dbPath)
      expectDomainSchema(migrated)
      expect(
        migrated
          .prepare('SELECT name FROM channels WHERE id = ?')
          .pluck()
          .get('legacy-channel')
      ).toBe('general')
      migrated.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('domain transactions', () => {
  it('creates related resources atomically', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId, ownerId } = seedDomainRoots(db)
    runInTransaction(db, () => {
      db.prepare(
        `INSERT INTO application_emojis
           (id, application_id, name, user_id)
         VALUES ('created-emoji', ?, 'created', ?)`
      ).run(applicationId, ownerId)
      db.prepare(
        `INSERT INTO application_role_connection_metadata
           (application_id, key, type, name, description)
         VALUES (?, 'score', 2, 'Score', 'Player score')`
      ).run(applicationId)
    })

    expect(
      db.prepare('SELECT COUNT(*) FROM application_emojis').pluck().get()
    ).toBe(1)
    expect(
      db
        .prepare('SELECT COUNT(*) FROM application_role_connection_metadata')
        .pluck()
        .get()
    ).toBe(1)
    db.close()
  })

  it('rolls back an update when a later write fails', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId } = seedDomainRoots(db)
    expect(() => {
      runInTransaction(db, () => {
        db.prepare('UPDATE applications SET name = ? WHERE id = ?').run(
          'Changed',
          applicationId
        )
        db.prepare(
          `INSERT INTO application_emojis (id, application_id, name)
           VALUES ('invalid', 'missing-application', 'invalid')`
        ).run()
      })
    }).toThrow()
    expect(
      db
        .prepare('SELECT name FROM applications WHERE id = ?')
        .pluck()
        .get(applicationId)
    ).toBe('Domain App')
    db.close()
  })

  it('deletes an event and its exceptions in one transaction', () => {
    const db = initializeDatabase(':memory:')
    const { guildId, ownerId } = seedDomainRoots(db)
    db.prepare(
      `INSERT INTO scheduled_events
         (id, guild_id, creator_id, name, scheduled_start_time, entity_type)
       VALUES ('event-delete', ?, ?, 'Delete me', '2030-01-01T00:00:00Z', 3)`
    ).run(guildId, ownerId)
    db.prepare(
      `INSERT INTO scheduled_event_exceptions (id, event_id)
       VALUES ('exception-delete', 'event-delete')`
    ).run()

    runInTransaction(db, () => {
      db.prepare('DELETE FROM scheduled_events WHERE id = ?').run(
        'event-delete'
      )
    })

    expect(
      db
        .prepare('SELECT COUNT(*) FROM scheduled_event_exceptions')
        .pluck()
        .get()
    ).toBe(0)
    db.close()
  })

  it('records entitlement consumption atomically', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId, skuId, userId } = seedDomainRoots(db)
    db.prepare(
      `INSERT INTO entitlements
         (id, sku_id, application_id, user_id)
       VALUES ('entitlement-consume', ?, ?, ?)`
    ).run(skuId, applicationId, userId)

    runInTransaction(db, () => {
      db.prepare(
        'UPDATE entitlements SET consumed = 1 WHERE id = ? AND consumed = 0'
      ).run('entitlement-consume')
      db.prepare(
        'INSERT INTO entitlement_consumptions (entitlement_id) VALUES (?)'
      ).run('entitlement-consume')
    })

    expect(
      db
        .prepare('SELECT consumed FROM entitlements WHERE id = ?')
        .pluck()
        .get('entitlement-consume')
    ).toBe(1)
    expect(
      db.prepare('SELECT COUNT(*) FROM entitlement_consumptions').pluck().get()
    ).toBe(1)
    db.close()
  })

  it('joins a lobby with its first message atomically', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId, channelId, ownerId, userId } = seedDomainRoots(db)
    db.prepare(
      `INSERT INTO lobbies (id, application_id, owner_id, linked_channel_id)
       VALUES ('lobby-join', ?, ?, ?)`
    ).run(applicationId, ownerId, channelId)

    runInTransaction(db, () => {
      db.prepare(
        `INSERT INTO lobby_members (lobby_id, user_id)
         VALUES ('lobby-join', ?)`
      ).run(userId)
      db.prepare(
        `INSERT INTO lobby_messages
           (id, lobby_id, channel_id, author_id, application_id, content)
         VALUES ('lobby-message', 'lobby-join', ?, ?, ?, 'joined')`
      ).run(channelId, userId, applicationId)
    })

    expect(db.prepare('SELECT COUNT(*) FROM lobby_members').pluck().get()).toBe(
      1
    )
    expect(
      db.prepare('SELECT COUNT(*) FROM lobby_messages').pluck().get()
    ).toBe(1)
    db.close()
  })

  it('removes a lobby member and their messages atomically', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId, channelId, ownerId, userId } = seedDomainRoots(db)
    db.prepare(
      `INSERT INTO lobbies (id, application_id, owner_id, linked_channel_id)
       VALUES ('lobby-leave', ?, ?, ?)`
    ).run(applicationId, ownerId, channelId)
    db.prepare(
      `INSERT INTO lobby_members (lobby_id, user_id)
       VALUES ('lobby-leave', ?)`
    ).run(userId)
    db.prepare(
      `INSERT INTO lobby_messages
         (id, lobby_id, channel_id, author_id, application_id, content)
       VALUES ('leaving-message', 'lobby-leave', ?, ?, ?, 'leaving')`
    ).run(channelId, userId, applicationId)

    runInTransaction(db, () => {
      db.prepare(
        'DELETE FROM lobby_messages WHERE lobby_id = ? AND author_id = ?'
      ).run('lobby-leave', userId)
      db.prepare(
        'DELETE FROM lobby_members WHERE lobby_id = ? AND user_id = ?'
      ).run('lobby-leave', userId)
    })

    expect(db.prepare('SELECT COUNT(*) FROM lobby_members').pluck().get()).toBe(
      0
    )
    expect(
      db.prepare('SELECT COUNT(*) FROM lobby_messages').pluck().get()
    ).toBe(0)
    db.close()
  })

  it('rejects asynchronous callbacks before committing their writes', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId } = seedDomainRoots(db)
    const asynchronousOperation = async () => {
      db.prepare(
        `INSERT INTO application_emojis (id, application_id, name)
         VALUES ('async-emoji', ?, 'async')`
      ).run(applicationId)
      await Promise.resolve()
      return 1
    }

    expect(() =>
      runInTransaction(db, asynchronousOperation as unknown as () => number)
    ).toThrow('Transaction operation must be synchronous')
    expect(
      db.prepare('SELECT COUNT(*) FROM application_emojis').pluck().get()
    ).toBe(0)
    db.close()
  })
})

describe('domain foreign-key cascades', () => {
  it('removes application-owned and owner-owned state with the application owner', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId, channelId, guildId, ownerId, skuId, userId } =
      seedDomainRoots(db)
    db.prepare(
      `INSERT INTO application_emojis (id, application_id, name, user_id)
       VALUES ('cascade-emoji', ?, 'cascade', ?)`
    ).run(applicationId, ownerId)
    db.prepare(
      `INSERT INTO entitlements (id, sku_id, application_id, user_id)
       VALUES ('cascade-entitlement', ?, ?, ?)`
    ).run(skuId, applicationId, userId)
    db.prepare(
      `INSERT INTO lobbies (id, application_id, owner_id, linked_channel_id)
       VALUES ('cascade-lobby', ?, ?, ?)`
    ).run(applicationId, ownerId, channelId)
    db.prepare(
      `INSERT INTO lobby_members (lobby_id, user_id)
       VALUES ('cascade-lobby', ?)`
    ).run(userId)
    db.prepare(
      `INSERT INTO application_commands
         (id, application_id, guild_id, name, version)
       VALUES ('cascade-command', ?, ?, 'cascade', '1')`
    ).run(applicationId, guildId)
    db.prepare(
      `INSERT INTO application_command_permissions
         (application_id, guild_id, command_id)
       VALUES (?, ?, 'cascade-command')`
    ).run(applicationId, guildId)
    db.prepare(
      `INSERT INTO application_level_command_permissions
         (application_id, guild_id)
       VALUES (?, ?)`
    ).run(applicationId, guildId)
    db.prepare(
      `INSERT INTO interactions
         (id, application_id, token, type, user_id)
       VALUES ('cascade-interaction', ?, 'cascade-token', 2, ?)`
    ).run(applicationId, userId)

    db.prepare('DELETE FROM users WHERE id = ?').run(ownerId)

    for (const table of [
      'applications',
      'application_emojis',
      'entitlements',
      'skus',
      'lobbies',
      'lobby_members',
      'application_commands',
      'application_command_permissions',
      'application_level_command_permissions',
      'interactions',
    ]) {
      expect(
        db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(),
        table
      ).toBe(0)
    }
    db.close()
  })

  it('removes guild-owned state when its guild is deleted', () => {
    const db = initializeDatabase(':memory:')
    const { guildId, ownerId } = seedDomainRoots(db)
    db.prepare(
      `INSERT INTO auto_moderation_rules
         (id, guild_id, creator_id, name, event_type, trigger_type)
       VALUES ('cascade-rule', ?, ?, 'Rule', 1, 1)`
    ).run(guildId, ownerId)
    db.prepare(
      `INSERT INTO scheduled_events
         (id, guild_id, creator_id, name, scheduled_start_time, entity_type)
       VALUES ('cascade-event', ?, ?, 'Event', '2030-01-01T00:00:00Z', 3)`
    ).run(guildId, ownerId)
    db.prepare(
      `INSERT INTO soundboard_sounds (id, guild_id, user_id, name)
       VALUES ('cascade-sound', ?, ?, 'Sound')`
    ).run(guildId, ownerId)
    db.prepare(
      `INSERT INTO stickers (id, guild_id, user_id, name, tags)
       VALUES ('cascade-sticker', ?, ?, 'Sticker', 'tag')`
    ).run(guildId, ownerId)
    db.prepare(
      `INSERT INTO guild_templates (code, source_guild_id, creator_id, name)
       VALUES ('cascade-template', ?, ?, 'Template')`
    ).run(guildId, ownerId)
    db.prepare(
      `INSERT INTO guild_onboarding_settings (guild_id) VALUES (?)`
    ).run(guildId)
    db.prepare(`INSERT INTO guild_widget_settings (guild_id) VALUES (?)`).run(
      guildId
    )
    db.prepare(
      `INSERT INTO guild_welcome_screen_settings (guild_id) VALUES (?)`
    ).run(guildId)
    db.prepare(
      `INSERT INTO guild_presentation_settings (guild_id) VALUES (?)`
    ).run(guildId)

    db.prepare('DELETE FROM guilds WHERE id = ?').run(guildId)

    for (const table of [
      'auto_moderation_rules',
      'scheduled_events',
      'soundboard_sounds',
      'stickers',
      'guild_templates',
      'guild_onboarding_settings',
      'guild_widget_settings',
      'guild_welcome_screen_settings',
      'guild_presentation_settings',
    ]) {
      expect(
        db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(),
        table
      ).toBe(0)
    }
    db.close()
  })

  it('removes channel-owned stage and lobby-message state', () => {
    const db = initializeDatabase(':memory:')
    const { applicationId, channelId, guildId, ownerId } = seedDomainRoots(db)
    db.prepare(
      `INSERT INTO stage_instances (id, guild_id, channel_id, topic)
       VALUES ('cascade-stage', ?, ?, 'Stage')`
    ).run(guildId, channelId)
    db.prepare(
      `INSERT INTO lobbies (id, application_id, owner_id, linked_channel_id)
       VALUES ('channel-lobby', ?, ?, ?)`
    ).run(applicationId, ownerId, channelId)
    db.prepare(
      `INSERT INTO lobby_messages
         (id, lobby_id, channel_id, author_id, application_id, content)
       VALUES ('channel-message', 'channel-lobby', ?, ?, ?, 'Message')`
    ).run(channelId, ownerId, applicationId)

    db.prepare('DELETE FROM channels WHERE id = ?').run(channelId)

    expect(
      db.prepare('SELECT COUNT(*) FROM stage_instances').pluck().get()
    ).toBe(0)
    expect(
      db.prepare('SELECT COUNT(*) FROM lobby_messages').pluck().get()
    ).toBe(0)
    expect(
      db
        .prepare('SELECT linked_channel_id FROM lobbies WHERE id = ?')
        .pluck()
        .get('channel-lobby')
    ).toBeNull()
    db.close()
  })
})

describe('isolated persistence fixtures', () => {
  it('seeds distinct application owners, bearer credentials, and users', () => {
    const db = initializeDatabase(':memory:')
    const { seedApplicationOwner, seedBearerCredential, seedSecondUser } =
      testHelpers

    const firstApplication = seedApplicationOwner(db)
    const secondApplication = seedApplicationOwner(db)
    const firstCredential = seedBearerCredential(db)
    const secondCredential = seedBearerCredential(db)
    const firstUser = seedSecondUser(db)
    const secondUser = seedSecondUser(db)

    expect(secondApplication).not.toEqual(firstApplication)
    expect(secondCredential).not.toEqual(firstCredential)
    expect(secondUser).not.toEqual(firstUser)
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM applications
           WHERE id IN (?, ?) AND owner_id IN (?, ?)`
        )
        .pluck()
        .get(
          firstApplication.applicationId,
          secondApplication.applicationId,
          firstApplication.ownerId,
          secondApplication.ownerId
        )
    ).toBe(2)
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM oauth2_access_tokens
           WHERE token IN (?, ?) AND user_id IN (?, ?)`
        )
        .pluck()
        .get(
          firstCredential.bearerToken,
          secondCredential.bearerToken,
          firstCredential.userId,
          secondCredential.userId
        )
    ).toBe(2)
    db.close()
  })

  it('seeds related lobby, stage, subscription, template, event, and webhook-original resources', () => {
    const db = initializeDatabase(':memory:')
    const {
      seedApplicationOwner,
      seedGuildTemplate,
      seedLobby,
      seedScheduledEvent,
      seedSkuSubscription,
      seedStageChannel,
      seedWebhookOriginalMessage,
    } = testHelpers
    const token = testHelpers.seedBot(db)
    const guildId = testHelpers.seedGuild(db, token)
    const channelId = testHelpers.seedChannel(db, guildId)
    const { applicationId, ownerId } = seedApplicationOwner(db)

    const lobby = seedLobby(db, applicationId, ownerId, channelId)
    const stage = seedStageChannel(db, guildId)
    const subscription = seedSkuSubscription(db, applicationId, ownerId)
    const template = seedGuildTemplate(db, guildId, ownerId)
    const event = seedScheduledEvent(db, guildId, ownerId, stage.stageChannelId)
    const original = seedWebhookOriginalMessage(
      db,
      applicationId,
      channelId,
      ownerId
    )
    const secondLobby = seedLobby(db, applicationId, ownerId, channelId)
    const secondStage = seedStageChannel(db, guildId)
    const secondSubscription = seedSkuSubscription(db, applicationId, ownerId)
    const secondTemplate = seedGuildTemplate(db, guildId, ownerId)
    const secondEvent = seedScheduledEvent(
      db,
      guildId,
      ownerId,
      secondStage.stageChannelId
    )
    const secondOriginal = seedWebhookOriginalMessage(
      db,
      applicationId,
      channelId,
      ownerId
    )

    expect(secondLobby.lobbyId).not.toBe(lobby.lobbyId)
    expect(secondStage.stageChannelId).not.toBe(stage.stageChannelId)
    expect(secondSubscription.subscriptionId).not.toBe(
      subscription.subscriptionId
    )
    expect(secondSubscription.skuId).not.toBe(subscription.skuId)
    expect(secondTemplate.templateCode).not.toBe(template.templateCode)
    expect(secondEvent.eventId).not.toBe(event.eventId)
    expect(secondOriginal.originalMessageId).not.toBe(
      original.originalMessageId
    )
    expect(secondOriginal.interactionId).not.toBe(original.interactionId)
    expect(secondOriginal.webhookToken).not.toBe(original.webhookToken)

    expect(
      db
        .prepare(
          'SELECT application_id FROM lobbies WHERE id = ? AND owner_id = ?'
        )
        .pluck()
        .get(lobby.lobbyId, ownerId)
    ).toBe(applicationId)
    expect(
      db
        .prepare('SELECT type FROM channels WHERE id = ?')
        .pluck()
        .get(stage.stageChannelId)
    ).toBe(13)
    expect(
      db
        .prepare('SELECT sku_id FROM subscriptions WHERE id = ?')
        .pluck()
        .get(subscription.subscriptionId)
    ).toBe(subscription.skuId)
    expect(
      db
        .prepare('SELECT source_guild_id FROM guild_templates WHERE code = ?')
        .pluck()
        .get(template.templateCode)
    ).toBe(guildId)
    expect(
      db
        .prepare('SELECT channel_id FROM scheduled_events WHERE id = ?')
        .pluck()
        .get(event.eventId)
    ).toBe(stage.stageChannelId)
    expect(
      db
        .prepare(
          `SELECT COUNT(*) FROM interactions
           WHERE initial_response_message_id = ? AND application_id = ?
             AND token = ?`
        )
        .pluck()
        .get(
          original.originalMessageId,
          original.webhookId,
          original.webhookToken
        )
    ).toBe(1)
    db.close()
  })

  it('creates independently disposable uploaded files', async () => {
    const { seedDisposableUploadedFile } = testHelpers

    const first = await seedDisposableUploadedFile('first upload')
    const second = await seedDisposableUploadedFile('second upload')
    expect(first.filePath).not.toBe(second.filePath)
    expect(readFileSync(first.filePath, 'utf8')).toBe('first upload')
    expect(readFileSync(second.filePath, 'utf8')).toBe('second upload')

    await first.cleanup()
    expect(existsSync(first.uploadDirectory)).toBe(false)
    expect(existsSync(second.filePath)).toBe(true)
    await second.cleanup()
  })
})
