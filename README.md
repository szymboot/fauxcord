# Fauxcord - Discord Mock Server

A mock server that replicates the behavior of the Discord REST API v10.  
Run integration tests for Discord bots and applications without connecting to the real service.

## Features

- **Discord API v10 compatible** — Covers channels, Guilds, messages, Webhooks, and OAuth2
- **Stateful consistency** — Messages created via POST can be retrieved via GET
- **Test control API** — Set up and reset test environments via `/_test/*`, including simulated users clicking bot-message buttons (`POST /_test/interactions` with `type: 3`)
- **Role mentions** — `mention_roles` of bot messages follows the content and `allowed_mentions`, so tests can prove that a message shows a role mention without pinging the role (see [docs/test-api.md](./docs/test-api.md#role-mentions))
- **Rate Limit headers** — Discord-compatible headers attached to responses (dummy values)
- **Snowflake IDs** — Automatically generates Discord-compatible IDs
- **File attachments** — Supports file uploads via multipart/form-data
- **Interaction token expiry** — Interaction tokens stop working 15 minutes after creation (webhook routes answer `401` / `50027 Invalid Webhook Token`); tests can expire one immediately via `POST /_test/interactions/:id/expire-token` (see [docs/test-api.md](./docs/test-api.md))
- **Autocomplete** — Tests can send autocomplete interactions (`POST /_test/interactions` with `type: 4` and a focused option), bots answer with callback type `8`, and tests read the returned `choices` (and any callback refused for the interaction type, as `rejected_callback_type`) via `GET /_test/interactions/:id/callback` (see [docs/test-api.md](./docs/test-api.md))
- **Modals** — Bots can show modals (callback type `9`) made of Labels with Text Inputs / String Selects, legacy Action Rows, and Text Display components (including confirmation modals with no inputs), and tests submit them via `POST /_test/interactions/:id/modal-submit` (see [docs/test-api.md](./docs/test-api.md))
- **Gateway (WebSocket)** — Identify / Heartbeat / Resume handshake and Dispatch events for messages, reactions, guilds, guild emoji, channels, members, and roles

## Verified Library Compatibility

Fauxcord is continuously verified against real Discord client libraries via a
Docker-based harness (`compat/`) — 21 libraries across 6 languages, checked
endpoint-by-endpoint against the mock.

| Language | Verified libraries |
| -------- | ------------------- |
| JS/TS    | discord.js, Oceanic.js |
| Python   | discord.py, Nextcord, Pycord, hikari, interactions.py |
| Go       | discordgo |
| C#       | Discord.Net.Rest |
| JVM      | Discord4J, Kord |
| Rust     | Serenity, Twilight |
| C        | Concord |

See [docs/libraries.md](./docs/libraries.md) for setup snippets per library,
and [compat/coverage-matrix.md](./compat/coverage-matrix.md) for the full
per-endpoint pass/fail breakdown.

## Quick Start

### Docker Compose (recommended)

```bash
# Clone the repository
git clone https://github.com/tomacheese/fauxcord
cd fauxcord

# Start
docker compose up -d

# Verify
curl http://localhost:3000/_mock/health
```

### Running locally

**Requirements:** Node.js 22 or later, pnpm (see `.node-version` for the version used in development/CI)

```bash
# Install dependencies
pnpm install

# Start the server
pnpm start

# Dev mode (auto-restarts on file changes)
pnpm dev
```

## Setting Up a Test Environment

After starting the server, first register a Bot token and Guild via `/_test/setup`.

```bash
curl -X POST http://localhost:3000/_test/setup \
  -H "Content-Type: application/json" \
  -d '{
    "token": "Bot mytoken123",
    "user": {
      "id": "1111111111111111111",
      "username": "TestBot"
    },
    "guilds": [
      {
        "id": "9876543210987654321",
        "name": "Test Guild",
        "channels": [
          { "id": "1234567890123456789", "name": "general", "type": 0 }
        ]
      }
    ]
  }'
```

**Example response:**

```json
{
  "token": "Bot mytoken123",
  "user": { "id": "1111111111111111111", "username": "TestBot" },
  "guilds": [
    {
      "id": "9876543210987654321",
      "name": "Test Guild",
      "channels": [
        { "id": "1234567890123456789", "name": "general", "type": 0 }
      ]
    }
  ]
}
```

## Common API Usage Examples

### Get a channel

```bash
curl http://localhost:3000/api/v10/channels/1234567890123456789 \
  -H "Authorization: Bot mytoken123"
```

### Send a message

```bash
curl -X POST http://localhost:3000/channels/1234567890123456789/messages \
  -H "Authorization: Bot mytoken123" \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello, World!"}'
```

### Create and execute a Webhook

```bash
# Create Webhook
WEBHOOK=$(curl -s -X POST http://localhost:3000/channels/1234567890123456789/webhooks \
  -H "Authorization: Bot mytoken123" \
  -H "Content-Type: application/json" \
  -d '{"name": "MyWebhook"}')

WEBHOOK_ID=$(echo $WEBHOOK | jq -r '.id')
WEBHOOK_TOKEN=$(echo $WEBHOOK | jq -r '.token')

# Execute Webhook
curl -X POST "http://localhost:3000/webhooks/$WEBHOOK_ID/$WEBHOOK_TOKEN?wait=true" \
  -H "Content-Type: application/json" \
  -d '{"content": "Webhook message", "username": "CustomBot"}'
```

### Get Guild information

```bash
curl http://localhost:3000/guilds/9876543210987654321 \
  -H "Authorization: Bot mytoken123"
```

### Bulk delete messages

```bash
curl -X POST http://localhost:3000/channels/1234567890123456789/messages/bulk-delete \
  -H "Authorization: Bot mytoken123" \
  -H "Content-Type: application/json" \
  -d '{"messages": ["id1", "id2", "id3"]}'
```

## Test Control API

To test a human joining a Guild, register a profile with `POST /_test/users`,
then call `POST /_test/guilds/:guildId/members/:userId` (optionally with
`{"nick":"Test nickname"}`). It returns the stored member and emits
`GUILD_MEMBER_ADD` through the Gateway for clients with the `GUILD_MEMBERS`
intent. See the [test API documentation](./docs/test-api.md) for errors and
the leave/rejoin flow using the existing member DELETE.

To test invite attribution, create an invite as a human with
`POST /_test/channels/:channelId/invites` (`{"inviter_id": "..."}`), then join a
user with `{"invite_code": "..."}`: the invite's `uses` is incremented in the
same transaction as the membership, and an invite reaching `max_uses` is removed.

To test a server administrator adding the already-connected bot to an existing
Guild, prepare the Guild without the bot (`"bot_present": false` on the Guild
in `POST /_test/setup`), seed its humans, roles and channels, then call
`POST /_test/guilds/:guildId/bot` with `{"token":"Bot mytoken123"}` (or
`{"application_id":"..."}`, optionally with `"roles":[...]`). The bot's live
Gateway sessions receive `GUILD_CREATE` without a restart. The same control
re-adds a bot that left or was removed, keeping the Guild's fixtures. See the
[test API documentation](./docs/test-api.md) for errors and ownership rules.

### Reset the test environment

```bash
# Reset only a specific Bot's data (Guild/channels are kept)
curl -X POST http://localhost:3000/_test/reset \
  -H "Content-Type: application/json" \
  -d '{"token": "Bot mytoken123"}'

# Full data reset
curl -X POST http://localhost:3000/_test/reset \
  -H "Content-Type: application/json" \
  -d '{}'
```

### Delete the test environment

```bash
curl -X DELETE "http://localhost:3000/_test/setup/Bot%20mytoken123"
```

### Force a live Gateway session to re-IDENTIFY

`POST /_test/gateway-session-invalidations` sends INVALID_SESSION (op 9,
`d: false`) to one exact session and closes it with `4009`, so the connected
client logs in again with IDENTIFY and receives fresh `READY`/`GUILD_CREATE`
snapshots. Keyed recovery, cleanup and a long-poll observation of the
replacement IDENTIFY are described in the
[test API documentation](./docs/test-api.md#forced-re-identify-of-a-live-gateway-session).
With `"trigger": "resume"` it instead rejects the session's next RESUME
(op 9 `d: false`, buffered events discarded), so a client that dropped its
connection must re-IDENTIFY; see
[Failed RESUME](./docs/test-api.md#failed-resume-trigger-resume).

### Simulate a zombie Gateway connection

`POST /_test/gateway-zombie-connections` keeps one session's socket open but
stops HEARTBEAT_ACKs and dispatches to it (events are buffered for RESUME),
until the client detects the missing ACK, closes and RESUMEs. Evidence covers
the start, last ACK, client close, RESUME and replayed sequences; see
[Zombie Gateway connections](./docs/test-api.md#zombie-gateway-connections).

### Simulate a guild outage

`POST /_test/gateway-guild-outages` makes one guild unavailable to one bot
setup: its sessions receive `GUILD_DELETE` (`unavailable: true`), no further
dispatch of that guild until it recovers, and then a fresh `GUILD_CREATE`
snapshot. IDENTIFY, RESUME, TTL and evidence are described in the
[test API documentation](./docs/test-api.md#simulated-guild-outage-guild_delete-unavailable--guild_create).

### Inject exact REST failures

`POST /_test/rest-faults` arms bounded failures (HTTP errors, `rate_limit`,
`delay`, `hold`, `disconnect`) for one exact REST request, scoped to a bot's
guild, with `times`, TTL, inspection counters and reset cleanup. A `hold` keeps
the selected request waiting until the test calls
`POST /_test/rest-faults/:id/release` (or until the control's TTL ends or it is
cancelled), then fails it (see
[held attempts](./docs/test-api.md#held-attempts-mode-hold)). Selectors include
message (including bulk deletion, optionally narrowed by `message_id`), channel,
ban, member, role, invite and voice-state routes, plus the ban-appeal
paths `GET /guilds/:guildId/channels`, `DELETE /users/@me/guilds/:guildId`,
guild application command and command-permission routes (consumable by the
bot's token or by an OAuth2 Bearer token of its application),
`GET /guilds/:guildId/roles`,
and, by interaction ID rather than secret token,
`POST /interactions/:interactionId/callback` and
`GET`/`PATCH`/`DELETE /interactions/:interactionId/messages/@original`. To arm those
before a fast bot answers, hold the simulated interaction's dispatch with a
`INTERACTION_CREATE` Gateway capture (`POST /_test/gateway-event-controls`), arm
the fault by the returned interaction ID, then release it. See the
[selector list](./docs/test-api.md#post-_testrest-faults--fail-bounded-exact-rest-attempts).

`POST /_test/rest-observations` counts and records requests of the same exact
selectors without failing or delaying them (including a `*` command wildcard for
command permissions), so tests can assert how many REST requests a bot sent. See
[Count exact REST requests](./docs/test-api.md#post-_testrest-observations--count-exact-rest-requests-without-failing-them).

### Inspect channel messages (for testing)

```bash
curl http://localhost:3000/_test/messages/1234567890123456789
```

## Environment Variables

| Variable       | Default                 | Description                                             |
| -------------- | ----------------------- | ------------------------------------------------------- |
| `PORT`         | `3000`                  | Listen port                                             |
| `HOST`         | `0.0.0.0`               | Bind address                                            |
| `DB_PATH`      | `/data/mock.db`         | SQLite file path                                        |
| `UPLOAD_PATH`  | `/data/uploads`         | Directory for storing attachments                       |
| `BASE_URL`     | `http://localhost:3000` | Used for attachment URL generation and OAuth2 redirects |
| `LOG_LEVEL`    | `info`                  | Log level (`debug` / `info` / `warn` / `error`)         |
| `DISABLE_AUTH` | `false`                 | Set to `true` to accept any token                       |
| `LATENCY_MS`   | `0`                     | Artificial latency added to all responses (ms)          |
| `GATEWAY_HEARTBEAT_INTERVAL_MS` | `41250` | Gateway heartbeat interval announced in HELLO (ms); `100`–`600000` |
| `SEED_FILE`    | _(none)_                | Path to a JSON file loaded automatically at startup     |

### Using SEED_FILE

You can automatically register Bots, Guilds, and channels at startup.

```bash
# Specify via environment variable
SEED_FILE=/path/to/seed.json pnpm start
```

Create a seed file based on `seed.example.json`.

## Supported Path Formats

All of the following path formats work.

| Path format           | Behavior                     |
| --------------------- | ---------------------------- |
| `/api/v10/{endpoint}` | Handled as v10 (recommended) |
| `/api/{endpoint}`     | Handled as v10               |
| `/{endpoint}`         | Handled as v10               |

**Unsupported versions (v6–v9) return `400`.**

## Authentication

### Bot token authentication

```
Authorization: Bot <token>
```

Only tokens previously registered via `/_test/setup` are valid.

Setting `DISABLE_AUTH=true` allows any token.

### Endpoints that do not require authentication

- `POST /webhooks/{id}/{token}` (Webhook execution)
- `GET /_mock/health`
- `/_test/*`

## Running Tests

```bash
# Run all tests
pnpm test

# Watch mode
pnpm test:watch

# Coverage
pnpm test:coverage
```

Run the short seeded API exploration with `pnpm fuzz:short`. See the
[model-based exploration guide](./docs/model-based-exploration.md) for replaying
explicit seeds and running longer scenarios.

## Directory Structure

```
src/
├── index.ts                # Entry point
├── config.ts               # Environment variable config
├── db.ts                   # SQLite initialization
├── snowflake.ts            # Snowflake ID generation
├── errors.ts               # Error code constants & helpers
├── test-helpers.ts         # Test helpers
├── integration.test.ts     # Integration tests
│
├── middleware/
│   ├── auth.ts             # Bot/Bearer token authentication
│   ├── cors.ts             # CORS configuration
│   ├── latency.ts          # Artificial latency
│   ├── rate-limit.ts       # Rate Limit headers
│   └── version.ts          # API version resolution
│
├── routes/
│   ├── channels.ts         # /channels/* endpoints
│   ├── guilds.ts           # /guilds/* endpoints
│   ├── mock.ts             # /_mock/* endpoints
│   ├── oauth2.ts           # /oauth2/* endpoints
│   ├── test.ts             # /_test/* endpoints
│   ├── users.ts            # /users/*, /applications/*
│   └── webhooks.ts         # /webhooks/* endpoints
│
├── services/
│   ├── attachments.ts      # File storage & delivery
│   ├── channels.ts         # Channel operations
│   ├── guilds.ts           # Guild operations
│   ├── messages.ts         # Message operations
│   ├── oauth2.ts           # OAuth2 flow
│   ├── test-control.ts     # Test control
│   ├── users.ts            # User operations
│   └── webhooks.ts         # Webhook operations
│
└── validators/
    ├── common.ts           # Common validation
    ├── guild.ts            # Guild validation
    ├── message.ts          # Message validation
    └── webhook.ts          # Webhook validation
```

## Tech Stack

| Item             | Technology                                                              |
| ---------------- | ----------------------------------------------------------------------- |
| Runtime          | Node.js (see `.node-version`)                                           |
| Framework        | [Hono](https://hono.dev/)                                               |
| DB               | SQLite + [better-sqlite3](https://github.com/WiseLibs/better-sqlite3)   |
| Type definitions | [discord-api-types](https://github.com/discordjs/discord-api-types) v10 |
| Testing          | [Vitest](https://vitest.dev/)                                           |

## Error Codes

Returns error codes fully compatible with Discord API v10.

| Code    | Description                             |
| ------- | --------------------------------------- |
| `10003` | Unknown Channel                         |
| `10004` | Unknown Guild                           |
| `10007` | Unknown Member                          |
| `10008` | Unknown Message                         |
| `10013` | Unknown User                            |
| `10015` | Unknown Webhook                         |
| `30003` | Maximum number of pins reached (50)     |
| `30007` | Maximum number of webhooks reached (15) |
| `50006` | Cannot send an empty message            |
| `50035` | Invalid Form Body (validation error)    |
| `50041` | Invalid API version provided            |

See [Getting Started](./docs/getting-started.md) for details.

## License

MIT
