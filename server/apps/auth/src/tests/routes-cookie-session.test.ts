import type { AuthRoutesDeps, HonoEnv } from '../routes'

import { useLogger } from '@guiiai/logg'
import { createErrorHandler } from '@proj-airi/backend-shared/http'
import {
  createInternalRequestSigner,
  createInternalRequestVerifier,
  generateInternalKeyPair,
  INTERNAL_SCOPES,
  INTERNAL_SERVICES,
} from '@proj-airi/backend-shared/internal-auth'
import { Hono } from 'hono'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAuthRoutes } from '../routes'

const testUser = {
  id: 'user-1',
  name: 'AIRI User',
  email: 'user@example.com',
  emailVerified: true,
  image: null,
  banned: false,
  banReason: null,
  banExpires: null,
  lastSeenAt: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
}

const testSession = {
  id: 'session-1',
  token: 'raw-session-token',
  userId: testUser.id,
  createdAt: new Date('2026-06-01T00:00:00.000Z'),
  updatedAt: new Date('2026-06-01T00:00:00.000Z'),
  expiresAt: new Date('2026-06-08T00:00:00.000Z'),
  ipAddress: null,
  userAgent: null,
}

let keyPair: Awaited<ReturnType<typeof generateInternalKeyPair>>

async function buildApp(overrides: {
  sessionResult?: { user: typeof testUser, session: typeof testSession } | null
  setCookies?: string[]
} = {}) {
  const consumeJti = vi.fn(async () => true)
  const getSession = vi.fn(async (_input: { headers: Headers, returnHeaders?: true, query?: { disableRefresh?: boolean } }) => {
    const headers = new Headers()
    for (const cookie of overrides.setCookies ?? [])
      headers.append('set-cookie', cookie)
    return {
      headers,
      response: overrides.sessionResult ?? null,
    }
  })
  const signJWT = vi.fn(async () => ({ token: 'signed-session-jwt' }))
  const deps: AuthRoutesDeps = {
    auth: {
      handler: vi.fn(async () => new Response('auth-handler')),
      api: {
        getSession,
        getJwks: vi.fn(async () => ({ keys: [] })),
        getOAuthServerConfig: vi.fn(),
        getOpenIdConfig: vi.fn(),
        signJWT,
      },
    } as never,
    db: {
      query: { user: { findFirst: vi.fn(async () => testUser) } },
    } as never,
    env: {
      PUBLIC_URL: 'https://api.airi.test',
      AUTH_UI_URL: 'https://accounts.airi.test/ui',
      ADDITIONAL_TRUSTED_ORIGINS: [],
      RATE_LIMIT_TRUSTED_PROXY: false,
    } as never,
    internalAuthVerifier: createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: keyPair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_SESSION_READ, INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
      replayStore: { consumeJti },
    }),
    socialAuthorization: { revokeForUser: vi.fn(async () => {}) },
    accountEvents: { publish: vi.fn(async () => '1-0') },
    rateLimitMetrics: null,
  }

  const signer = createInternalRequestSigner({
    issuer: INTERNAL_SERVICES.API,
    privateKey: keyPair.privateJwk,
  })
  const routes = await createAuthRoutes(deps)
  const app = new Hono<HonoEnv>()
    .onError(createErrorHandler(useLogger('routes-cookie-session-test')))
    .route('/', routes)

  return { app, getSession, signJWT, signer, consumeJti }
}

describe('cookie session and session-jwt routes', () => {
  beforeAll(async () => {
    keyPair = await generateInternalKeyPair('test-api-1')
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects unsigned or wrong-scope requests on GET /internal/auth/session', async () => {
    const { app, signer, getSession } = await buildApp({
      sessionResult: { user: testUser, session: testSession },
    })

    const unsigned = await app.request('/internal/auth/session', {
      headers: { Cookie: 'better-auth.session_token=signed-cookie' },
    })
    expect(unsigned.status).toBe(401)
    expect(getSession).not.toHaveBeenCalled()

    const wrongScope = await signer.signRequest({
      method: 'GET',
      url: '/internal/auth/session',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })
    const forbidden = await app.request('/internal/auth/session', {
      headers: {
        ...wrongScope.headers,
        Cookie: 'better-auth.session_token=signed-cookie',
      },
    })
    expect(forbidden.status).toBe(403)
    expect(getSession).not.toHaveBeenCalled()
  })

  it('resolves an active cookie session on signed GET /internal/auth/session without Redis replay writes', async () => {
    const refreshedCookie = 'better-auth.session_token=renewed; Path=/; HttpOnly; SameSite=Lax'
    const { app, getSession, signer, consumeJti } = await buildApp({
      sessionResult: { user: testUser, session: testSession },
      setCookies: [refreshedCookie],
    })

    const signed = await signer.signRequest({
      method: 'GET',
      url: '/internal/auth/session',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })
    const response = await app.request('/internal/auth/session', {
      headers: {
        ...signed.headers,
        Cookie: 'better-auth.session_token=signed-cookie',
        Authorization: 'Bearer should-be-stripped',
      },
    })

    expect(response.status).toBe(200)
    expect(consumeJti).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([refreshedCookie])
    expect(await response.json()).toEqual({
      userId: 'user-1',
      sessionId: 'session-1',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      expiresAt: '2026-06-08T00:00:00.000Z',
    })
    const forwardedCall = getSession.mock.calls[0]![0]
    expect(forwardedCall.headers.get('cookie')).toBe('better-auth.session_token=signed-cookie')
    expect(forwardedCall.headers.get('authorization')).toBeNull()
    expect(forwardedCall.query).toBeUndefined()

    const signedNoRefresh = await signer.signRequest({
      method: 'GET',
      url: '/internal/auth/session?disableRefresh=true',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })
    const noRefreshRes = await app.request('/internal/auth/session?disableRefresh=true', {
      headers: {
        ...signedNoRefresh.headers,
        Cookie: 'better-auth.session_token=signed-cookie',
      },
    })
    expect(noRefreshRes.status).toBe(200)
    expect(getSession.mock.calls[1]![0].query).toEqual({ disableRefresh: true })
  })

  it('rejects Bearer-only requests and banned users on signed GET /internal/auth/session', async () => {
    const bearerOnly = await buildApp({
      sessionResult: { user: testUser, session: testSession },
    })
    const signedBearerOnly = await bearerOnly.signer.signRequest({
      method: 'GET',
      url: '/internal/auth/session',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })
    const bearerRes = await bearerOnly.app.request('/internal/auth/session', {
      headers: {
        ...signedBearerOnly.headers,
        Authorization: 'Bearer some-jwt',
      },
    })
    expect(bearerRes.status).toBe(401)
    expect(bearerOnly.getSession).not.toHaveBeenCalled()

    const banned = await buildApp({
      sessionResult: {
        user: { ...testUser, banned: true, banExpires: null },
        session: testSession,
      },
    })
    const signedBanned = await banned.signer.signRequest({
      method: 'GET',
      url: '/internal/auth/session',
      audience: INTERNAL_SERVICES.AUTH,
      scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
    })
    const bannedRes = await banned.app.request('/internal/auth/session', {
      headers: {
        ...signedBanned.headers,
        Cookie: 'better-auth.session_token=signed-cookie',
      },
    })
    expect(bannedRes.status).toBe(401)
  })

  it('mints a 5-minute JWT from an active cookie session and forwards refreshed Set-Cookie', async () => {
    const refreshedCookie = 'better-auth.session_token=renewed; Path=/; HttpOnly; SameSite=Lax'
    const { app, getSession, signJWT } = await buildApp({
      sessionResult: { user: testUser, session: testSession },
      setCookies: [refreshedCookie],
    })

    const response = await app.request('/api/auth/session-jwt', {
      method: 'POST',
      headers: {
        'Cookie': 'better-auth.session_token=signed-cookie',
        'Authorization': 'Bearer ignored',
        'Origin': 'https://airi.moeru.ai',
        'Sec-Fetch-Site': 'same-origin',
      },
    })

    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual([refreshedCookie])
    const body = await response.json() as { token: string, expiresIn: number, expiresAt: string }
    expect(body.token).toBe('signed-session-jwt')
    expect(body.expiresIn).toBe(300)
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false)

    const forwardedHeaders = getSession.mock.calls[0]![0].headers
    expect(forwardedHeaders.get('cookie')).toBe('better-auth.session_token=signed-cookie')
    expect(forwardedHeaders.get('authorization')).toBeNull()

    expect(signJWT).toHaveBeenCalledTimes(1)
    const signCall = signJWT.mock.calls[0] as unknown as [{ body: { payload: Record<string, unknown> } }]
    const payload = signCall[0].body.payload
    expect(payload.sub).toBe('user-1')
    expect(payload.sid).toBe('session-1')
    expect(payload.iss).toBe('https://api.airi.test/api/auth')
    expect(payload.aud).toBe('https://api.airi.test')
    expect(Number(payload.exp) - Number(payload.iat)).toBe(300)

    const publicOriginRes = await app.request('/api/auth/session-jwt', {
      method: 'POST',
      headers: {
        Cookie: 'better-auth.session_token=signed-cookie',
        Origin: 'https://api.airi.test',
      },
    })
    expect(publicOriginRes.status).toBe(200)
  })

  it('rejects cross-site origins, Bearer-only calls, and banned users on POST /api/auth/session-jwt', async () => {
    const { app, signJWT } = await buildApp({
      sessionResult: { user: testUser, session: testSession },
    })

    const crossSite = await app.request('/api/auth/session-jwt', {
      method: 'POST',
      headers: {
        'Cookie': 'better-auth.session_token=signed-cookie',
        'Origin': 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      },
    })
    expect(crossSite.status).toBe(403)

    const untrustedOrigin = await app.request('/api/auth/session-jwt', {
      method: 'POST',
      headers: {
        Cookie: 'better-auth.session_token=signed-cookie',
        Origin: 'https://evil.example',
      },
    })
    expect(untrustedOrigin.status).toBe(403)

    const bearerOnly = await app.request('/api/auth/session-jwt', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer some-jwt',
        Origin: 'https://airi.moeru.ai',
      },
    })
    expect(bearerOnly.status).toBe(401)
    expect(signJWT).not.toHaveBeenCalled()

    const banned = await buildApp({
      sessionResult: {
        user: { ...testUser, banned: true, banExpires: null },
        session: testSession,
      },
    })
    const bannedRes = await banned.app.request('/api/auth/session-jwt', {
      method: 'POST',
      headers: {
        Cookie: 'better-auth.session_token=signed-cookie',
        Origin: 'https://airi.moeru.ai',
      },
    })
    expect(bannedRes.status).toBe(401)
    expect(banned.signJWT).not.toHaveBeenCalled()
  })
})
