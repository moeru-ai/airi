import type { AuthSession } from '@proj-airi/auth-shared'

import type { HonoEnv } from '../types/hono'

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

import { createAuthInternalClient } from '../services/adapters/auth-internal'
import { createAccountRoutes } from './account'

const testUser: AuthSession['user'] = {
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

describe('account deletion orchestration route', () => {
  let keyPair: Awaited<ReturnType<typeof generateInternalKeyPair>>
  let verifier: ReturnType<typeof createInternalRequestVerifier>

  beforeAll(async () => {
    keyPair = await generateInternalKeyPair('test-api-1')
    verifier = createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [{
        issuer: INTERNAL_SERVICES.API,
        publicKeys: keyPair.publicJwks.keys,
        allowedScopes: [INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE],
      }],
    })
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function buildTestApp(options: {
    authenticated?: boolean
    hasRenewingSubscription?: boolean
    hasRenewingStripeSubscription?: boolean
    authFetch?: ReturnType<typeof vi.fn<typeof fetch>>
  } = {}) {
    const hasRenewingSubscription = vi.fn(async () => options.hasRenewingSubscription ?? false)
    const hasRenewingStripeSubscription = vi.fn(async () => options.hasRenewingStripeSubscription ?? false)
    const authFetch = options.authFetch ?? vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      success: true,
      message: 'User deleted',
    }), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': 'better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
      },
    }))
    const signer = createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: keyPair.privateJwk,
    })
    const authInternalClient = createAuthInternalClient('http://auth.internal:3000', signer, authFetch)

    const app = new Hono<HonoEnv>()
      .onError(createErrorHandler(useLogger('account-route-test')))
      .use('*', async (c, next) => {
        c.set('user', options.authenticated === false ? null : testUser)
        c.set('session', null)
        await next()
      })
      .route('/api/v1/account', createAccountRoutes({
        revenuecatSubscriber: { hasRenewingSubscription },
        membershipService: { hasRenewingStripeSubscription },
        authInternalClient,
      }))

    return { app, hasRenewingSubscription, hasRenewingStripeSubscription, authFetch }
  }

  it('requires authentication on POST /api/v1/account/delete', async () => {
    const { app, hasRenewingSubscription, authFetch } = buildTestApp({ authenticated: false })
    const response = await app.request('/api/v1/account/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })

    expect(response.status).toBe(401)
    expect(hasRenewingSubscription).not.toHaveBeenCalled()
    expect(authFetch).not.toHaveBeenCalled()
  })

  it.each([{}, { confirm: false }, { confirm: 'true' }, { confirm: true, userId: 'other' }])(
    'rejects invalid confirmation body %j with 400 before checking subscriptions or Auth',
    async (body) => {
      const { app, hasRenewingSubscription, authFetch } = buildTestApp()
      const response = await app.request('/api/v1/account/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      expect(response.status).toBe(400)
      expect(hasRenewingSubscription).not.toHaveBeenCalled()
      expect(authFetch).not.toHaveBeenCalled()
    },
  )

  it('returns 409 SUBSCRIPTION_ACTIVE before contacting Auth when a subscription can still renew', async () => {
    const { app, hasRenewingSubscription, authFetch } = buildTestApp({ hasRenewingSubscription: true })
    const response = await app.request('/api/v1/account/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'SUBSCRIPTION_ACTIVE' })
    expect(hasRenewingSubscription).toHaveBeenCalledWith('user-1')
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('returns 409 SUBSCRIPTION_ACTIVE before contacting Auth when a Stripe subscription can still renew', async () => {
    const { app, hasRenewingStripeSubscription, authFetch } = buildTestApp({ hasRenewingStripeSubscription: true })
    const response = await app.request('/api/v1/account/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'SUBSCRIPTION_ACTIVE' })
    expect(hasRenewingStripeSubscription).toHaveBeenCalledWith('user-1')
    expect(authFetch).not.toHaveBeenCalled()
  })

  it('signs POST /internal/auth/delete-account, forwards user headers, and relays expired Set-Cookie headers', async () => {
    const { app, authFetch } = buildTestApp()
    const response = await app.request('/api/v1/account/delete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer user-oidc-jwt',
        'Cookie': 'better-auth.session_token=signed',
        'Origin': 'https://airi.moeru.ai',
        'Referer': 'https://airi.moeru.ai/settings/account',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ confirm: true }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, message: 'User deleted' })
    expect(response.headers.getSetCookie()).toEqual([
      'better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
    ])
    expect(authFetch).toHaveBeenCalledTimes(1)

    const [url, init] = authFetch.mock.calls[0]!
    expect(String(url)).toBe('http://auth.internal:3000/internal/auth/delete-account')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBe(JSON.stringify({ userId: 'user-1' }))

    const forwardedHeaders = new Headers(init?.headers)
    expect(forwardedHeaders.get('authorization')).toBe('Bearer user-oidc-jwt')
    expect(forwardedHeaders.get('cookie')).toBe('better-auth.session_token=signed')
    expect(forwardedHeaders.get('origin')).toBe('https://airi.moeru.ai')
    expect(forwardedHeaders.get('referer')).toBe('https://airi.moeru.ai/settings/account')
    expect(forwardedHeaders.get('sec-fetch-site')).toBe('same-origin')

    const principal = await verifier.verifyRequest({
      headers: forwardedHeaders,
      method: 'POST',
      url: String(url),
      rawBody: new TextEncoder().encode(String(init?.body ?? '')),
      requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
    })
    expect(principal.issuer).toBe(INTERNAL_SERVICES.API)
  })

  it('maps Auth 401, 403 SESSION_NOT_FRESH, generic 403, malformed payloads, and 5xx or network errors cleanly', async () => {
    const authFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'UNAUTHORIZED', message: 'Active session is required' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: 'SESSION_NOT_FRESH', message: 'Sign in again before deleting your account.' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 'FORBIDDEN', message: 'Untrusted request origin' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: 123, message: { bad: true } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ error: 'INTERNAL_SERVER_ERROR', message: 'redis down' }, { status: 500 }))
      .mockRejectedValueOnce(new Error('network error'))

    const { app } = buildTestApp({ authFetch })
    const makeRequest = () => app.request('/api/v1/account/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    })

    expect((await makeRequest()).status).toBe(401)

    const stale = await makeRequest()
    expect(stale.status).toBe(403)
    expect(await stale.json()).toMatchObject({ error: 'SESSION_NOT_FRESH' })

    expect((await makeRequest()).status).toBe(403)
    expect((await makeRequest()).status).toBe(502)
    expect((await makeRequest()).status).toBe(502)
    expect((await makeRequest()).status).toBe(502)
    expect((await makeRequest()).status).toBe(502)
  })
})
