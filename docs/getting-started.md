# Getting Started

## What is Fauxcord?

A mock server for Discord REST API v10.  
It lets you automate testing of bots and apps without connecting to the real Discord.

**What it can do:**

- Send, fetch, edit, and delete messages
- Reactions, pins, Webhooks
- Guild / channel / member / role operations
- OAuth2 flows (Authorization Code / Client Credentials / Refresh Token)
- File attachments
- Gateway (WebSocket): Identify / Heartbeat / Resume, and Dispatch events for
  messages, reactions, guilds, guild emoji, channels, members, and roles

**What it cannot do:**

- Voice / video
- Sharding, ETF/zlib compression, privileged intents

---

## 1. Start the server

### Docker (recommended)

```bash
docker run -p 3000:3000 ghcr.io/tomacheese/fauxcord:latest
```

To persist data:

```bash
docker run -p 3000:3000 -v fauxcord-data:/data ghcr.io/tomacheese/fauxcord:latest
```

### Docker Compose

```bash
# Download compose.yaml and start
curl -O https://raw.githubusercontent.com/tomacheese/fauxcord/master/compose.yaml
docker compose up -d
```

### Local (Node.js + pnpm; see `.node-version` for the exact version)

```bash
git clone https://github.com/tomacheese/fauxcord
cd fauxcord
pnpm install
pnpm dev     # Dev mode (auto-restarts on file changes)
```

Verify it's running:

```bash
curl http://localhost:3000/_mock/health
# → {"status":"ok","version":"1.0.0","db":"ok","uptime":1}
```

---

## 2. Set up a Bot

Fauxcord keeps track of which Bot tokens are valid.  
Before running your tests, register a token and Guild via `/_test/setup`.

```bash
curl -X POST http://localhost:3000/_test/setup \
  -H "Content-Type: application/json" \
  -d '{
    "token": "Bot mytoken",
    "user": {
      "id": "111111111111111111",
      "username": "MyTestBot"
    },
    "guilds": [
      {
        "id": "222222222222222222",
        "name": "My Test Server",
        "channels": [
          { "id": "333333333333333333", "name": "general", "type": 0 },
          { "id": "444444444444444444", "name": "logs",    "type": 0 }
        ]
      }
    ]
  }'
```

> All `id` fields are optional. When omitted, a Discord-compatible Snowflake ID is generated automatically.

---

## 3. Call the API

Once set up, you can make requests using the same URL format as the real Discord API.

### Send a message

```bash
curl -X POST http://localhost:3000/api/v10/channels/333333333333333333/messages \
  -H "Authorization: Bot mytoken" \
  -H "Content-Type: application/json" \
  -d '{"content": "Hello, Fauxcord!"}'
```

```json
{
  "id": "1513052391153471489",
  "content": "Hello, Fauxcord!",
  "author": { "id": "111111111111111111", "username": "MyTestBot", "bot": true },
  "timestamp": "2026-06-07T05:30:01.205000+00:00",
  ...
}
```

### List messages

```bash
curl http://localhost:3000/api/v10/channels/333333333333333333/messages \
  -H "Authorization: Bot mytoken"
```

### Create and execute a Webhook

```bash
# Create
WH=$(curl -s -X POST http://localhost:3000/api/v10/channels/333333333333333333/webhooks \
  -H "Authorization: Bot mytoken" \
  -H "Content-Type: application/json" \
  -d '{"name": "My Webhook"}')

WH_ID=$(echo $WH | jq -r '.id')
WH_TOKEN=$(echo $WH | jq -r '.token')

# Execute
curl -X POST "http://localhost:3000/webhooks/$WH_ID/$WH_TOKEN?wait=true" \
  -H "Content-Type: application/json" \
  -d '{"content": "Webhook message!"}'
```

---

## 4. URL formats

All of the following formats are accepted.

| URL format              | Behavior                       |
| ----------------------- | ------------------------------ |
| `/api/v10/channels/...` | Recommended (Discord standard) |
| `/api/channels/...`     | Handled as v10                 |
| `/channels/...`         | Handled as v10                 |

> Anything other than v10, such as `/api/v9/`, returns `400 (50041)`.

---

## 5. Reset test data

You can reset data before and after each test case.

```bash
# Delete all messages and Webhooks (Bot / Guild / Channel are kept)
curl -X POST http://localhost:3000/_test/reset \
  -H "Content-Type: application/json" \
  -d '{}'

# Reset only a specific Bot's data
curl -X POST http://localhost:3000/_test/reset \
  -H "Content-Type: application/json" \
  -d '{"token": "Bot mytoken"}'
```

For full details on the test control API → [test-api.md](./test-api.md)

---

## 6. Seed data automatically at startup (SEED_FILE)

Instead of calling `/_test/setup` every time, you can load data automatically at startup.

```bash
SEED_FILE=/path/to/seed.json pnpm start
```

See `seed.example.json` for the format of `seed.json`.

---

## 7. Disable authentication (DISABLE_AUTH)

If you want to allow access with any token:

```bash
DISABLE_AUTH=true pnpm start
```

> Tokens that have been set up continue to work with their registered user information.  
> Unregistered tokens are treated as a dummy Bot (`MockBot`).

---

## 8. Connect to the Gateway (WebSocket)

Connecting to the URL returned by `/gateway/bot` (`ws://localhost:3000`) lets you receive Dispatch events (such as `MESSAGE_CREATE`) after completing the HELLO → IDENTIFY → READY handshake.

```javascript
import WebSocket from 'ws'

const ws = new WebSocket('ws://localhost:3000')
ws.on('message', (raw) => {
  const payload = JSON.parse(raw.toString())
  if (payload.op === 10) {
    // HELLO -> IDENTIFY
    ws.send(
      JSON.stringify({
        op: 2,
        d: { token: 'Bot mytoken', intents: 513 },
      })
    )
  }
  console.log(payload)
})
```

### Direct messages and group DMs

Message and reaction events from a DM or group-DM channel (a channel without a
guild) follow Discord's routing instead of the guild broadcast:

- They are delivered only to the bot(s) that are **recipients** of the channel
  (the bot a DM was created for, plus any bot added as a group-DM recipient) —
  never to other bots connected to the same Fauxcord. Human recipients have no
  Gateway session, so a human's DM to the bot reaches only the bot.
- Sessions need `DIRECT_MESSAGES` (`4096`) for `MESSAGE_CREATE`,
  `MESSAGE_UPDATE` and `MESSAGE_DELETE`, and `DIRECT_MESSAGE_REACTIONS` (`8192`)
  for `MESSAGE_REACTION_ADD`, `MESSAGE_REACTION_REMOVE`,
  `MESSAGE_REACTION_REMOVE_ALL` and `MESSAGE_REACTION_REMOVE_EMOJI`. A session
  holding only the guild variants (`GUILD_MESSAGES`, `GUILD_MESSAGE_REACTIONS`)
  receives nothing from a DM, and a guild channel's events are unaffected by the
  DM intents.
- Payloads carry no `guild_id` and no `member`. The message `content` is always
  delivered in a DM (Fauxcord does not model the privileged `MESSAGE_CONTENT`
  intent, so content is never withheld, as on Discord for DMs).
- This applies to messages sent by the bot over REST and to human messages
  injected with `POST /_test/channels/:channelId/messages` on a DM channel. A
  bot recipient also receives the events of its own actions, as on Discord.
- Fauxcord does not dispatch `TYPING_START`, so `DIRECT_MESSAGE_TYPING` has no
  effect.

When the bot leaves a guild (`DELETE /users/@me/guilds/:guildId`), is kicked or
banned, or the guild is deleted (`DELETE /guilds/:guildId`), its sessions with
the `GUILDS` intent receive `GUILD_DELETE` (`{ "id": "<guild id>" }`) and the
guild disappears from later READY payloads. Leaving, a kick or a ban only
detaches the bot: the guild and its human members, channels and voice states
survive for test controls, while deleting the guild removes everything. See
[Test API](test-api.md#remove-a-guild-from-the-bot-through-discord-rest-guild_delete).

---

## 9. Slash commands and interactions

Register a global command, then simulate a user invoking it via the
`/_test/interactions` endpoint (no real Discord client required):

```bash
# Register a global command
curl -X POST http://localhost:3000/api/v10/applications/111111111111111111/commands \
  -H "Authorization: Bot mytoken" \
  -H "Content-Type: application/json" \
  -d '{"name": "ping", "description": "Replies with pong"}'

# Simulate a user running /ping
curl -X POST http://localhost:3000/_test/interactions \
  -H "Content-Type: application/json" \
  -d '{
    "application_id": "111111111111111111",
    "command_name": "ping",
    "guild_id": "222222222222222222",
    "channel_id": "333333333333333333"
  }'
```

Your bot receives an `INTERACTION_CREATE` Gateway event for the simulated
interaction and responds via the callback endpoint:

```bash
curl -X POST "http://localhost:3000/interactions/<interaction_id>/<interaction_token>/callback" \
  -H "Content-Type: application/json" \
  -d '{"type": 4, "data": {"content": "pong"}}'
```

Followup messages reuse the Webhook API, treating the application ID as the
webhook ID and the interaction token as the webhook token:

```bash
curl -X POST "http://localhost:3000/webhooks/111111111111111111/<interaction_token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "a followup message"}'
```

See [test-api.md](./test-api.md) for the full `/_test/interactions` request
shape.

### User commands and modals

Register a USER command (`"type": 2`) and pass the user it is invoked on as
`target_id`; the interaction carries `data.target_id` and `data.resolved`. When
the bot answers with a modal (callback type `9`), read it back from
`GET /_test/interactions/<interaction_id>/callback` and submit it with
`POST /_test/interactions/<interaction_id>/modal-submit`, which dispatches a
native `MODAL_SUBMIT` interaction the bot answers like any other:

```bash
curl -X POST http://localhost:3000/_test/interactions \
  -H "Content-Type: application/json" \
  -d '{"application_id": "111111111111111111", "command_name": "Mute",
       "target_id": "444444444444444444", "guild_id": "222222222222222222",
       "channel_id": "333333333333333333", "user_id": "555555555555555555"}'

curl -X POST http://localhost:3000/_test/interactions/<interaction_id>/modal-submit \
  -H "Content-Type: application/json" -H "X-Interaction-Token: <interaction_token>" \
  -d '{"application_id": "111111111111111111",
       "custom_id": "user_mute:444444444444444444", "values": {"reason": "Spam"}}'
```

`target_id` and `user_id` must be existing users (create them with
`POST /_test/users`); in a guild the invoking `user_id` must also be a member,
otherwise the submission returns `404`. See
[test-api.md](./test-api.md#user-context-commands) for payloads, supported
modal components, and validation errors.

### Autocomplete

Simulate a user typing into an option of a slash command with `"type": 4` and
exactly one option marked `"focused": true` (its `value` is the partial text,
always a string). The bot must answer with callback type `8`; read the choices
it returned from the callback observation:

```bash
curl -X POST http://localhost:3000/_test/interactions \
  -H "Content-Type: application/json" \
  -d '{"application_id": "111111111111111111", "type": 4, "command_name": "ban",
       "guild_id": "222222222222222222", "channel_id": "333333333333333333",
       "options": [{"name": "user", "type": 3, "value": "to", "focused": true}]}'

curl "http://localhost:3000/_test/interactions/<interaction_id>/callback?application_id=111111111111111111" \
  -H "X-Interaction-Token: <interaction_token>"
# {"responded": true, "initial_callback_type": 8, "choices": [{"name": "Tom", "value": "1"}], …}
```

Any other callback type is refused with `400` and leaves the interaction
unacknowledged; the observation then reports `"responded": false` with
`"rejected_callback_type": <type>` so a test can fail fast. See
[test-api.md](./test-api.md#autocomplete-interactions-type-4).

### Button clicks

Simulate a user clicking a button on a message the bot sent with
`"type": 3` (the bot receives a native `MESSAGE_COMPONENT` interaction whose
`message` is the clicked message):

```bash
curl -X POST http://localhost:3000/_test/interactions \
  -H "Content-Type: application/json" \
  -d '{"type": 3, "application_id": "111111111111111111",
       "channel_id": "333333333333333333", "message_id": "<message_id>",
       "custom_id": "appeal", "user_id": "555555555555555555"}'
```

The message must have been sent by that application and carry an enabled,
non-link button with that exact `custom_id`; in a guild `user_id` must be a
member. See [test-api.md](./test-api.md#button-clicks-message_component) for
the payload and every rejection.

---

### OAuth command permission overrides

The guild permission list, individual permission GET, and individual permission
PUT endpoints accept an unexpired local OAuth Bearer token whose `client_id`
matches the application ID and whose space-separated scopes include
`applications.commands.permissions.update`. This applies to both global and
guild commands and all three URL prefixes. PUT replaces the stored overrides;
`{"permissions":[]}` clears them. Missing, malformed, expired, or revoked
credentials return `401`; a different application or insufficient scope returns
`403` with code `50001` (Missing Access).

For a local test, request a token using the existing simplified client-credentials
flow. Set `client_id` to the bot user ID used when registering the commands:

```bash
curl -X POST http://localhost:3000/api/v10/oauth2/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode 'grant_type=client_credentials' \
  --data-urlencode 'client_id=111111111111111111' \
  --data-urlencode 'scope=applications.commands.permissions.update'
```

The application ID in the command position addresses the application-level list,
as on Discord: `PUT .../commands/{application_id}/permissions` sets it and
`GET` returns it (an empty `permissions` array until set), and
`GET .../commands/permissions` includes an entry whose `id` is the application
ID while that list is non-empty. The list applies to every command of the
application that has no overrides of its own (see rule 2 below).

Use the returned `access_token` as `Authorization: Bearer <access_token>` when
calling `/applications/{application_id}/guilds/{guild_id}/commands/{command_id}/permissions`.
Tokens exchanged through Fauxcord's authorization-code flow work with the same
application and scope checks. A bot token used as a Bearer credential is invalid.
Permission tokens do not authorize command CRUD.

#### Acting as a user

To exercise the user-based rules Discord applies, issue a token for a chosen
existing user with [`POST /_test/oauth2/tokens`](./test-api.md#post-_testoauth2tokens--issue-a-bearer-token-for-a-chosen-user)
(`client_id`, `user_id`, `scope`, optional `expires_in`). For `PUT .../commands/{command_id}/permissions`,
a token with a user (`user_id` set: this control or the authorization-code flow) is
rejected with `403` and code `50013` (Missing Permissions), leaving the stored
overrides unchanged, unless all of these hold. They run after the scope,
application, guild and command checks and payload validation:

1. The user is a guild member who is the owner or has `ADMINISTRATOR`, or has both
   `MANAGE_GUILD` and `MANAGE_ROLES` (guild-level permissions: `@everyone` plus
   assigned roles).
2. The user can run the command. The owner and Administrators always can.
   Otherwise Fauxcord resolves the command's currently stored overrides for the
   user: a user override first, then the user's roles (any role allow wins over
   role denies), then the `@everyone` override whose ID is the guild ID. A command
   with no stored overrides at all (never set, or cleared with `[]`) uses the
   application-level list instead, resolved in the same order; a command with
   any override of its own, even an unrelated one such as a channel entry,
   ignores the application-level list. With no matching entry it falls back to
   `default_member_permissions`: `null` means
   everyone, `"0"` nobody (without Administrator), anything else requires all of
   those bits. Channel overrides are ignored. This precedence is Fauxcord's
   approximation of Discord's documented "has the ability to run the command".
3. Every role entry in the payload other than `@everyone` exists in the guild and
   is strictly below the user's highest role (the owner is exempt from the
   hierarchy, but a role that does not exist is still rejected; a member with
   no role besides `@everyone` ranks as `@everyone`). Role order follows
   `position`, then the lower ID. User and channel entries are not checked
   further: Discord does not document a rule for them.

Editing the application-level list itself
(`PUT .../commands/{application_id}/permissions`) with a user-bound token follows
rules 1 and 3 only: the list belongs to no single command, so the "can run the
command" check (rule 2) is skipped. Bot tokens and client-credentials tokens keep
their current access to this route as well.

The authorization-code flow always authorizes the fixed user
`2222222222222222222`, who is not a guild member unless you add them, so its
tokens are rejected for edits until you join that user or make them the owner;
use the token control to pick another user. Tokens without a user (client credentials) and the owning bot keep their current
access to permission GET/PUT, and permission GET routes keep their current
authorization, as mock compatibility.

These are emulator conventions: for `authorization_code` and
`client_credentials`, Fauxcord's token endpoint accepts `client_id` in the form
body, auto-registers unknown clients, and does not verify client secrets (only
the [`refresh_token` grant](#refreshing-an-oauth2-token) authenticates the
client). Its client-credentials tokens have no user identity and skip the
user checks above. Existing owning Bot access to permission GET/PUT is retained
for compatibility. On [Discord](https://docs.discord.com/developers/interactions/application-commands#permissions),
permission edits require a Bearer token authorized by a user with sufficient
guild/resource permissions. Discord's [client-credentials flow](https://docs.discord.com/developers/topics/oauth2#client-credentials-grant)
authenticates the client and returns a token for the bot owner; team applications
are restricted to `identify` and `applications.commands.update`. Do not assume
Fauxcord's simplified token issuance or Bot permission edits work on Discord.

### Refreshing an OAuth2 token

`POST /oauth2/token` (form-urlencoded, under `/api/v10`, `/api` or bare) with
`grant_type=refresh_token` exchanges a refresh token for a new access token and
refresh token, the way Discord does and the way Go's `golang.org/x/oauth2`
`TokenSource` sends it. Refresh tokens come from the authorization-code flow and
from [`POST /_test/oauth2/tokens`](./test-api.md#post-_testoauth2tokens--issue-a-bearer-token-for-a-chosen-user);
client-credentials tokens have none.

The client authenticates with `client_id` + `client_secret`, either in the form
body or as `Authorization: Basic base64(client_id:client_secret)` (each part
form-urlencoded first, as RFC 6749 says; the header wins when both are sent).
The client must exist and the secret must equal its stored one. Clients created
by the authorization-code flow or the client-credentials grant use
`mock_secret`; register the secret your system under test will send with the
`client_secret` field of `/_test/oauth2/tokens`.

```bash
curl -X POST http://localhost:3000/api/v10/oauth2/token \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode 'grant_type=refresh_token' \
  --data-urlencode 'refresh_token=mock_refresh_token_…' \
  --data-urlencode 'client_id=111111111111111111' \
  --data-urlencode 'client_secret=my-secret'
```

| Response                                 | When                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------- |
| `200` token response                     | `{access_token, token_type: "Bearer", expires_in, refresh_token, scope}`               |
| `401` `{"error":"invalid_client"}`       | Missing or malformed credentials, unknown client, or wrong secret                      |
| `400` `{"error":"invalid_request"}`      | `refresh_token` is missing                                                             |
| `400` `{"error":"invalid_grant"}`        | The refresh token is unknown, revoked, already used, or was issued to another client   |

Refresh tokens are single-use. A successful refresh issues a new access token
and refresh token for the same user, client and scope with the default lifetime
(7 days), and invalidates the previous access token and refresh token. The new
token authorizes exactly like the original (for example `GET /oauth2/@me` and
command permission edits) and, because it keeps the client, is deleted with the
setup by `DELETE /_test/setup/:token`. An expired access token can still be
refreshed.

### Signing a user in: `GET /users/@me` with a Bearer token

A dashboard that signs a user in through OAuth2 calls `GET /users/@me` with the
user's access token to learn who signed in. Fauxcord answers an unexpired
`Authorization: Bearer <access_token>` of a user with the user the token is
bound to, not with the application's bot. It is a bot only when the token's
user ID belongs to one (a test bound the token to a bot's ID with
`POST /_test/oauth2/tokens`, or registered a bot under the fixed sign-in ID
below). The answer is the same under `/api/v10`, `/api` and bare paths, and for
`/users/@me` and `/users/%40me`. The token can come from the
authorization-code flow (`GET /oauth2/authorize` → `POST /oauth2/token`;
Fauxcord renders no sign-in or consent page: `/oauth2/authorize` redirects to
`redirect_uri` at once with a code for the fixed user `2222222222222222222`, see
[Acting as a user](#acting-as-a-user)), from the `refresh_token` grant, or from
[`POST /_test/oauth2/tokens`](./test-api.md#post-_testoauth2tokens--issue-a-bearer-token-for-a-chosen-user)
for any registered user, so several users of one application can sign in.

```bash
curl http://localhost:3000/api/v10/users/@me \
  -H "Authorization: Bearer mock_access_token_…"
```

```json
{
  "id": "2222222222222222222",
  "username": "MockUser",
  "discriminator": "0",
  "avatar": null,
  "bot": false,
  "flags": 0,
  "public_flags": 0,
  "global_name": null,
  "primary_guild": null,
  "mfa_enabled": false,
  "locale": "en-US"
}
```

The common fields (`id`, `username`, `discriminator`, `avatar`, `flags`,
`public_flags`, `global_name`, `primary_guild`) are the same as in
`GET /users/{user_id}` and in the `user` of `GET /oauth2/@me`; `bot` matches
`GET /users/{user_id}` (`GET /oauth2/@me` omits it). The
current-user-only fields follow the bot's answer and the spec's
`UserPIIResponse`: `mfa_enabled` is always `false` and `locale` always
`"en-US"`.

| Token                                                        | Response                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------- |
| User token with `identify`                                   | `200`, the user object without `email` and `verified`         |
| User token with `identify` and `email`                       | `200`, the user object plus `"email": null, "verified": false` |
| User token without `identify` (also `email` alone)           | `403` `{"message":"403: Forbidden","code":50001}`             |
| Unknown, expired or revoked token                            | `401` `{"message":"401: Unauthorized","code":0}`              |
| Token without a user (client credentials) or a deleted user  | `401` `{"message":"401: Unauthorized","code":0}`              |
| Bot token                                                    | `200`, the bot user (unchanged)                               |

Discord documents that `identify` allows `/users/@me` without an email and that
`email` adds the email if the user has one. Fauxcord stores no email for users,
so with the `email` scope every user has none: `email` is `null` and `verified`
is `false`. The committed spec lists only `identify` as the OAuth2 scope of this
operation, so Fauxcord requires it; the `403` / `50001` answer without it
mirrors Fauxcord's other Bearer scope checks and **was not measured on real
Discord**. With `DISABLE_AUTH=true`, an unregistered Bearer token stands for
the dummy user `000000000000000000` with no scopes, so it gets `401` (or `403`
if a test registered that user ID). `PATCH /users/@me` and
`GET /users/@me/guilds` still answer bot tokens only, and the other
`/users/@me/*` routes keep their current authentication.

## Environment variables

| Variable       | Default                 | Description                                         |
| -------------- | ----------------------- | --------------------------------------------------- |
| `PORT`         | `3000`                  | Port number                                         |
| `HOST`         | `0.0.0.0`               | Bind address                                        |
| `DB_PATH`      | `/data/mock.db`         | SQLite file path                                    |
| `UPLOAD_PATH`  | `/data/uploads`         | Attachment storage directory                        |
| `BASE_URL`     | `http://localhost:3000` | Used to generate attachment URLs                    |
| `DISABLE_AUTH` | `false`                 | Set `true` to bypass authentication                 |
| `LATENCY_MS`   | `0`                     | Artificial latency added to all responses (ms)      |
| `GATEWAY_HEARTBEAT_INTERVAL_MS` | `41250` | Gateway heartbeat interval announced in HELLO (ms); `100`–`600000` |
| `SEED_FILE`    | _(none)_                | Path to a JSON file loaded automatically at startup |

---

## Next steps

- [test-api.md](./test-api.md) — Details of the test control API
- [libraries.md](./libraries.md) — How to connect discord.js / discord.py / Discord.Net and more
