import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createFullTestApp, seedBot } from '../test-helpers'
import type { Database } from '../db'

/** User fields every user representation of Fauxcord shares. */
const COMMON_FIELDS = [
  'id',
  'username',
  'discriminator',
  'avatar',
  'public_flags',
  'flags',
  'global_name',
  'primary_guild',
] as const

/** Fixed identity the mock authorization page signs in. */
const AUTHORIZE_USER_ID = '2222222222222222222'

describe('GET /users/@me with an OAuth2 user access token', () => {
  let db: Database
  let app: ReturnType<typeof createFullTestApp>['app']
  let cleanup: () => void
  const botToken = 'Bot currentusertoken'
  const botUserId = '111111111111111111'

  beforeEach(() => {
    const context = createFullTestApp()
    db = context.db
    app = context.app
    cleanup = context.cleanup
    seedBot(db, botToken, botUserId)
  })

  afterEach(() => {
    cleanup()
  })

  /**
   * Registers a human user through the test control.
   * @param id - User ID
   * @param username - Username
   * @returns The user ID
   */
  async function registerUser(id: string, username: string): Promise<string> {
    const response = await app.request('/_test/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, username, global_name: `${username} Shown` }),
    })
    expect(response.status).toBe(201)
    return id
  }

  /**
   * Issues a user-bound token through `POST /_test/oauth2/tokens`.
   * @param userId - Token user
   * @param scope - Granted scopes
   * @param clientId - Application (client) ID
   * @returns The access token
   */
  async function issueToken(
    userId: string,
    scope: string,
    clientId = botUserId
  ): Promise<string> {
    const response = await app.request('/_test/oauth2/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, user_id: userId, scope }),
    })
    expect(response.status).toBe(201)
    const body = (await response.json()) as { access_token: string }
    return body.access_token
  }

  /**
   * Signs the fixed user in through the authorization page and the code
   * exchange, like a dashboard does.
   * @param scope - Requested scopes
   * @returns The access token
   */
  async function signInWithCode(scope: string): Promise<string> {
    const redirectUri = 'https://dashboard.test/callback'
    const authorize = await app.request(
      `/api/v10/oauth2/authorize?${new URLSearchParams({
        client_id: botUserId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope,
        state: 'xyz',
      }).toString()}`
    )
    expect(authorize.status).toBe(302)
    const location = new URL(authorize.headers.get('Location') ?? '')
    const code = location.searchParams.get('code')
    expect(code).toBeTruthy()
    const exchange = await app.request('/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        redirect_uri: redirectUri,
        client_id: botUserId,
        client_secret: 'mock_secret',
      }).toString(),
    })
    expect(exchange.status).toBe(200)
    const body = (await exchange.json()) as { access_token: string }
    return body.access_token
  }

  /**
   * Requests the current user with a Bearer token.
   * @param token - Access token
   * @param path - Request path
   * @returns The response
   */
  function getCurrentUser(
    token: string,
    path = '/api/v10/users/@me'
  ): Promise<Response> | Response {
    return app.request(path, { headers: { Authorization: `Bearer ${token}` } })
  }

  /**
   * Reads a JSON response body.
   * @param response - Response, possibly pending
   * @returns The parsed body
   */
  async function readJson<T>(
    response: Promise<Response> | Response
  ): Promise<T> {
    const resolved = await response
    return (await resolved.json()) as T
  }

  it('answers a token from the authorization-code flow with its user', async () => {
    const token = await signInWithCode('identify')
    const response = await getCurrentUser(token)
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toEqual({
      id: AUTHORIZE_USER_ID,
      username: 'MockUser',
      discriminator: '0',
      avatar: null,
      bot: false,
      flags: 0,
      public_flags: 0,
      global_name: null,
      primary_guild: null,
      mfa_enabled: false,
      locale: 'en-US',
    })
    expect(body.id).not.toBe(botUserId)
  })

  it('answers a token from POST /_test/oauth2/tokens with its user', async () => {
    const userId = await registerUser('333333333333333333', 'Dashboarder')
    const response = await getCurrentUser(await issueToken(userId, 'identify'))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      id: userId,
      username: 'Dashboarder',
      global_name: 'Dashboarder Shown',
      bot: false,
    })
  })

  it('agrees with GET /oauth2/@me and GET /users/{id} on the common fields', async () => {
    const userId = await registerUser('333333333333333333', 'Dashboarder')
    db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run('a_hash', userId)
    const token = await issueToken(userId, 'identify')
    const current = await readJson<Record<string, unknown>>(
      getCurrentUser(token)
    )
    const oauth2 = await readJson<{ user: Record<string, unknown> }>(
      app.request('/api/v10/oauth2/@me', {
        headers: { Authorization: `Bearer ${token}` },
      })
    )
    const byId = await readJson<Record<string, unknown>>(
      app.request(`/api/v10/users/${userId}`, {
        headers: { Authorization: botToken },
      })
    )
    for (const field of COMMON_FIELDS) {
      expect(current[field], field).toEqual(oauth2.user[field])
      expect(current[field], field).toEqual(byId[field])
    }
    expect(current.bot).toBe(byId.bot)
    expect(current.avatar).toBe('a_hash')
  })

  it('answers identically on every prefix and on /users/%40me', async () => {
    const token = await signInWithCode('identify email')
    const bodies: unknown[] = []
    for (const prefix of ['/api/v10', '/api', '']) {
      for (const me of ['@me', '%40me']) {
        const response = await getCurrentUser(token, `${prefix}/users/${me}`)
        expect(response.status, `${prefix}/users/${me}`).toBe(200)
        bodies.push(await response.json())
      }
    }
    for (const body of bodies) expect(body).toEqual(bodies[0])
  })

  it('omits email and verified without the email scope', async () => {
    const token = await signInWithCode('identify')
    const body = await readJson<Record<string, unknown>>(getCurrentUser(token))
    expect(body).not.toHaveProperty('email')
    expect(body).not.toHaveProperty('verified')
  })

  it('reports no stored email with the email scope', async () => {
    const userId = await registerUser('333333333333333333', 'Mailer')
    for (const token of [
      await signInWithCode('identify email'),
      await issueToken(userId, 'email identify'),
    ]) {
      const response = await getCurrentUser(token)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        email: null,
        verified: false,
      })
    }
  })

  it('rejects a token without the identify scope with 403 / 50001', async () => {
    const userId = await registerUser('333333333333333333', 'Scoped')
    for (const scope of ['guilds', 'email', 'identify.extra']) {
      for (const path of ['/api/v10/users/@me', '/users/%40me']) {
        const response = await getCurrentUser(
          await issueToken(userId, scope),
          path
        )
        expect(response.status, `${scope} ${path}`).toBe(403)
        expect(await response.json()).toEqual({
          message: '403: Forbidden',
          code: 50_001,
        })
      }
    }
  })

  it('rejects expired, revoked and unknown tokens with 401', async () => {
    const userId = await registerUser('333333333333333333', 'Expired')
    const expired = await issueToken(userId, 'identify')
    db.prepare(
      "UPDATE oauth2_access_tokens SET expires_at = datetime('now', '-1 minute') WHERE token = ?"
    ).run(expired)
    const revoked = await issueToken(userId, 'identify')
    const revoke = await app.request('/api/v10/oauth2/token/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: revoked }).toString(),
    })
    expect(revoke.status).toBe(200)
    for (const token of [expired, revoked, 'mock_access_token_unknown']) {
      for (const path of ['/api/v10/users/@me', '/users/%40me']) {
        const response = await getCurrentUser(token, path)
        expect(response.status, `${token} ${path}`).toBe(401)
        expect(await response.json()).toEqual({
          message: '401: Unauthorized',
          code: 0,
        })
      }
    }
  })

  it('rejects a token without a user with 401', async () => {
    const grant = await app.request('/api/v10/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: botUserId,
        scope: 'identify email',
      }).toString(),
    })
    expect(grant.status).toBe(200)
    const { access_token: token } = await readJson<{ access_token: string }>(
      grant
    )
    for (const path of ['/api/v10/users/@me', '/users/%40me']) {
      const response = await getCurrentUser(token, path)
      expect(response.status).toBe(401)
    }
  })

  it('rejects a token whose user no longer exists with 401', async () => {
    const userId = await registerUser('333333333333333333', 'Gone')
    const token = await issueToken(userId, 'identify')
    db.prepare('DELETE FROM users WHERE id = ?').run(userId)
    const response = await getCurrentUser(token)
    expect(response.status).toBe(401)
  })

  it('answers each of two users of one application with their own user', async () => {
    const first = await registerUser('333333333333333333', 'First')
    const second = await registerUser('444444444444444444', 'Second')
    const firstToken = await issueToken(first, 'identify')
    const secondToken = await issueToken(second, 'identify')
    const firstBody = await readJson<{ id: string; username: string }>(
      getCurrentUser(firstToken)
    )
    const secondBody = await readJson<{ id: string; username: string }>(
      getCurrentUser(secondToken, '/users/%40me')
    )
    expect(firstBody).toMatchObject({ id: first, username: 'First' })
    expect(secondBody).toMatchObject({ id: second, username: 'Second' })
  })

  it('keeps the bot-token answer unchanged', async () => {
    const expected = {
      id: botUserId,
      username: 'TestBot',
      discriminator: '0',
      avatar: null,
      bot: true,
      flags: 0,
      public_flags: 0,
      global_name: null,
      mfa_enabled: false,
      locale: 'en-US',
      verified: true,
    }
    for (const path of ['/api/v10/users/@me', '/users/%40me']) {
      const response = await app.request(path, {
        headers: { Authorization: botToken },
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(expected)
    }
  })
})
