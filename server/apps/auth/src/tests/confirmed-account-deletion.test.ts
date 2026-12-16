import type { RedisSetNxClient } from '@proj-airi/backend-shared/internal-auth'

import type { AuthInstance } from '../auth'
import type { AuthDatabase } from '../db'
import type { HonoEnv } from '../routes'

import { createHmac } from 'node:crypto'

import { useLogger } from '@guiiai/logg'
import { createErrorHandler } from '@proj-airi/backend-shared/http'
import {
  createInternalRequestSigner,
  createInternalRequestVerifier,
  createRedisReplayStore,
  generateInternalKeyPair,
  INTERNAL_SCOPES,
  INTERNAL_SERVICES,
} from '@proj-airi/backend-shared/internal-auth'
import { hashPassword } from 'better-auth/crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as schema from '@proj-airi/auth-shared'

import { createAuth } from '../auth'
import { parseAuthEnv } from '../env'
import { createAuthRoutes } from '../routes'
import { createSocialAuthorizationRevoker } from '../social-authorization'
import { createTestDatabase } from './mock-db'

function createMemoryRedisSetNx(): RedisSetNxClient {
  const seen = new Set<string>()
  return {
    async set(key) {
      if (seen.has(key))
        return null
      seen.add(key)
      return 'OK'
    },
  }
}

describe('internal account deletion on Auth', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>
  let auth: AuthInstance
  let app: Hono<HonoEnv>
  let internalSigner: ReturnType<typeof createInternalRequestSigner>
  const secret = 'test-secret-test-secret-test-secret'
  let revoker: ReturnType<typeof createSocialAuthorizationRevoker>
  const revokeForUser = vi.fn(async (_userId: string) => {})
  const publishAccountEvent = vi.fn(async () => '1-0')
  const publishAuthEvent = vi.fn(async () => '1-0')

  beforeAll(async () => {
    db = await createTestDatabase()

    const keyPair = await generateInternalKeyPair('test-api-1')
    internalSigner = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: keyPair.privateJwk,
    })

    // PGlite and node-postgres use the same Drizzle adapter contract in these handler tests.
    const authDb = db as unknown as AuthDatabase
    const env = parseAuthEnv({
      DATABASE_URL: 'postgres://localhost/test',
      REDIS_URL: 'redis://localhost:6379',
      PUBLIC_URL: 'http://localhost:3000',
      BETTER_AUTH_SECRET: secret,
      INTERNAL_AUTH_PUBLIC_JWKS: JSON.stringify(keyPair.publicJwks),
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
    })
    revoker = createSocialAuthorizationRevoker(authDb, env, vi.fn<typeof fetch>())
    auth = createAuth(authDb, env, {
      send: vi.fn(),
      sendVerification: vi.fn(),
      sendPasswordReset: vi.fn(),
      sendMagicLink: vi.fn(),
      sendChangeEmailConfirmation: vi.fn(),
      sendDeleteAccountVerification: vi.fn(),
    }, undefined, {
      authEvents: { publish: publishAuthEvent },
    })
    const verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: env.INTERNAL_AUTH_PUBLIC_JWKS.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_SESSION_READ, INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
      replayStore: createRedisReplayStore(createMemoryRedisSetNx()),
    })
    const routes = await createAuthRoutes({
      auth,
      db: authDb,
      env,
      internalAuthVerifier: verifier,
      socialAuthorization: { revokeForUser },
      accountEvents: { publish: publishAccountEvent },
      rateLimitMetrics: null,
    })
    app = new Hono<HonoEnv>()
      .onError(createErrorHandler(useLogger('internal-account-deletion-test')))
      .route('/', routes)
  })

  beforeEach(async () => {
    vi.resetAllMocks()
    revokeForUser.mockImplementation(revoker.revokeForUser)
    publishAccountEvent.mockResolvedValue('1-0')
    await db.delete(schema.user)
    await seedAccount()
  })

  afterAll(async () => {
    await db.$client.close()
  })

  /** Seeds an account with a fresh persisted session, without contacting a social provider. */
  async function seedAccount(id = 'owner', email = 'person@example.com') {
    await db.insert(schema.user).values({ id, name: id, email, emailVerified: true })
    await db.insert(schema.account).values({ id, userId: id, providerId: 'steam', accountId: id })
    await db.insert(schema.session).values({
      id: `session-${id}`,
      token: `token-${id}`,
      userId: id,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
  }

  /** Signs native access tokens with Better Auth's real JWKS while leaving session authority in the database. */
  async function accessToken(sid?: string, subject = 'owner') {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const signed = await auth.api.signJWT({
      body: {
        payload: {
          sub: subject,
          ...(sid ? { sid } : {}),
          iss: 'http://localhost:3000/api/auth',
          aud: 'http://localhost:3000',
          iat: nowSeconds,
          exp: nowSeconds + 300,
        },
      },
    })
    return signed.token
  }

  function signedCookieHeader(token = 'token-owner'): string {
    const signature = createHmac('sha256', secret).update(token).digest('base64')
    return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`
  }

  async function requestInternalDeletion({
    body = { userId: 'owner' },
    bearerToken,
    cookieToken,
    origin,
    scope = INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    unsigned = false,
  }: {
    body?: unknown
    bearerToken?: string
    cookieToken?: string
    origin?: string
    scope?: string
    unsigned?: boolean
  } = {}) {
    const serializedBody = JSON.stringify(body)
    const headers = new Headers({ 'Content-Type': 'application/json' })
    if (!unsigned) {
      const signed = await internalSigner.signRequest({
        method: 'POST',
        url: 'http://localhost:3000/internal/auth/delete-account',
        body: serializedBody,
        audience: INTERNAL_SERVICES.AUTH,
        scope,
      })
      for (const [key, value] of Object.entries(signed.headers))
        headers.set(key, value)
    }
    if (bearerToken !== undefined) {
      headers.set('Authorization', `Bearer ${bearerToken}`)
    }
    else if (cookieToken !== undefined) {
      headers.set('Cookie', signedCookieHeader(cookieToken))
      if (origin)
        headers.set('Origin', origin)
    }

    return app.request('http://localhost:3000/internal/auth/delete-account', {
      method: 'POST',
      headers,
      body: serializedBody,
    })
  }

  it('rejects public Better Auth deletion endpoints with 404', async () => {
    const token = await accessToken('session-owner')
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
    }

    expect((await app.request('http://localhost:3000/api/auth/delete-account', {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirm: true }),
    })).status).toBe(404)

    expect((await app.request('http://localhost:3000/api/auth/delete-user', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).status).toBe(404)
  })

  it('enforces S2S Ed25519 auth, scope, and single-use jti replay protection', async () => {
    const token = await accessToken('session-owner')
    expect((await requestInternalDeletion({ bearerToken: token, unsigned: true })).status).toBe(401)
    expect((await requestInternalDeletion({ bearerToken: token, scope: INTERNAL_SCOPES.AUTH_SESSION_READ })).status).toBe(403)

    const body = JSON.stringify({ userId: 'owner' })
    const signed = await internalSigner.signRequest({
      method: 'POST',
      url: 'http://localhost:3000/internal/auth/delete-account',
      body,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      ...signed.headers,
    }
    const first = await app.request('http://localhost:3000/internal/auth/delete-account', {
      method: 'POST',
      headers,
      body,
    })
    expect(first.status).toBe(200)

    const replay = await app.request('http://localhost:3000/internal/auth/delete-account', {
      method: 'POST',
      headers,
      body,
    })
    expect(replay.status).toBe(401)
  })

  it.each(['steam-id@steam.placeholder.local', 'apple-id@apple.placeholder.local', 'person@example.com'])(
    'deletes %s via OIDC JWT with active sid, revokes before publishing, expires cookies, and leaves other accounts intact',
    async (email) => {
      await db.update(schema.user).set({ email }).where(eq(schema.user.id, 'owner'))
      await seedAccount('other', 'other@example.com')
      await db.insert(schema.session).values({
        id: 'second-session',
        token: 'second-token',
        userId: 'owner',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })

      const token = await accessToken('session-owner')
      const response = await requestInternalDeletion({ bearerToken: token })

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true, message: 'User deleted' })
      expect(revokeForUser).toHaveBeenCalledWith('owner')
      expect(publishAccountEvent).toHaveBeenCalledWith('user.deleted', {
        id: 'user-deletion:owner',
        payload: { userId: 'owner' },
      })
      expect(revokeForUser.mock.invocationCallOrder[0]).toBeLessThan(publishAccountEvent.mock.invocationCallOrder[0])
      expect(await db.select().from(schema.user).where(eq(schema.user.id, 'owner'))).toHaveLength(0)
      expect(await db.select().from(schema.session).where(eq(schema.session.userId, 'owner'))).toHaveLength(0)
      expect(await db.select().from(schema.account).where(eq(schema.account.userId, 'owner'))).toHaveLength(0)
      expect(await db.select().from(schema.user).where(eq(schema.user.id, 'other'))).toHaveLength(1)
      expect(response.headers.getSetCookie().some(cookie => cookie.includes('better-auth.session_token=') && cookie.includes('Max-Age=0'))).toBe(true)
      expect((await requestInternalDeletion({ bearerToken: token })).status).toBe(401)
    },
  )

  it.each([{}, { userId: '' }, { userId: 'owner', extra: true }])('rejects invalid payload %j', async (body) => {
    expect((await requestInternalDeletion({ body, bearerToken: await accessToken('session-owner') })).status).toBe(400)
    expect(revokeForUser).not.toHaveBeenCalled()
    expect(await db.select().from(schema.user)).toHaveLength(1)
  })

  it('rejects missing or invalid user authentication and mismatched userId', async () => {
    expect((await requestInternalDeletion()).status).toBe(401)
    expect((await requestInternalDeletion({ bearerToken: 'invalid-token' })).status).toBe(401)

    await seedAccount('other', 'other@example.com')
    const mismatch = await requestInternalDeletion({
      body: { userId: 'other' },
      bearerToken: await accessToken('session-owner', 'owner'),
    })
    expect(mismatch.status).toBe(403)
    expect(revokeForUser).not.toHaveBeenCalled()
  })

  it.each(['cookie', 'JWT'])('rejects stale sessions even with a fresh %s credential', async (credential) => {
    await db.update(schema.session).set({ createdAt: new Date(Date.now() - 6 * 60 * 1000) })
    const response = credential === 'JWT'
      ? await requestInternalDeletion({ bearerToken: await accessToken('session-owner') })
      : await requestInternalDeletion({ cookieToken: 'token-owner', origin: 'http://localhost:3000' })

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: 'SESSION_NOT_FRESH' })
    expect(revokeForUser).not.toHaveBeenCalled()
  })

  it.each([
    ['https://untrusted.example', 403],
    ['http://localhost:3000', 200],
  ])('checks browser origin %s for cookie sessions (status %s)', async (origin, status) => {
    const response = await requestInternalDeletion({ cookieToken: 'token-owner', origin })
    expect(response.status).toBe(status)
    expect(revokeForUser).toHaveBeenCalledTimes(status === 200 ? 1 : 0)
  })

  it.each([undefined, 'missing-session', 'session-other'])('rejects a native JWT without its own active session (%s)', async (sid) => {
    await seedAccount('other', 'other@example.com')
    expect((await requestInternalDeletion({ bearerToken: await accessToken(sid) })).status).toBe(401)
    expect(revokeForUser).not.toHaveBeenCalled()
  })

  it.each(['revocation', 'account event publish'])('preserves the account after %s failure and permits retry', async (step) => {
    if (step === 'revocation')
      revokeForUser.mockRejectedValueOnce(new Error('provider unavailable'))
    else
      publishAccountEvent.mockRejectedValueOnce(new Error('redis unavailable'))

    const token = await accessToken('session-owner')
    expect((await requestInternalDeletion({ bearerToken: token })).status).toBe(500)
    expect(await db.select().from(schema.user)).toHaveLength(1)
    expect(await db.select().from(schema.session)).toHaveLength(1)
    if (step === 'revocation')
      expect(publishAccountEvent).not.toHaveBeenCalled()

    expect((await requestInternalDeletion({ bearerToken: token })).status).toBe(200)
  })

  it('requires real sign-in to replace an old session, even when the browser keeps its old cookie', async () => {
    await db.insert(schema.account).values({
      id: 'credential-owner',
      userId: 'owner',
      providerId: 'credential',
      accountId: 'owner',
      password: await hashPassword('deletion-test-password'),
    })
    await db.update(schema.session).set({ createdAt: new Date(Date.now() - 6 * 60 * 1000) })
    expect((await requestInternalDeletion({ cookieToken: 'token-owner', origin: 'http://localhost:3000' })).status).toBe(403)

    const signedIn = await app.request('http://localhost:3000/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'http://localhost:3000',
        'Cookie': signedCookieHeader('token-owner'),
      },
      body: JSON.stringify({ email: 'person@example.com', password: 'deletion-test-password' }),
    })
    expect(signedIn.status).toBe(200)
    const freshCookie = signedIn.headers.getSetCookie().find(header => header.startsWith('better-auth.session_token='))?.split(';')[0]
    expect(freshCookie).toBeTruthy()

    const serializedBody = JSON.stringify({ userId: 'owner' })
    const signed = await internalSigner.signRequest({
      method: 'POST',
      url: 'http://localhost:3000/internal/auth/delete-account',
      body: serializedBody,
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })
    const deleted = await app.request('http://localhost:3000/internal/auth/delete-account', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'http://localhost:3000',
        'Cookie': freshCookie!,
        ...signed.headers,
      },
      body: serializedBody,
    })
    expect(deleted.status).toBe(200)
  })
})
