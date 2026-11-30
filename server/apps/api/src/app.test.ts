import { describe, expect, it, vi } from 'vitest'

import { buildApp } from './app'

function createTestDeps(webAppUrl = 'https://airi.moeru.ai') {
  const redisSubscriber = {
    on: vi.fn(),
    subscribe: vi.fn(async () => 1),
    unsubscribe: vi.fn(async () => 0),
  }
  const redis = {
    duplicate: vi.fn(() => redisSubscriber),
    publish: vi.fn(async () => 0),
  }

  return {
    db: { query: { user: { findFirst: vi.fn() } } } as never,
    attachmentService: {} as never,
    characterCardService: {} as never,
    characterService: {} as never,
    chatService: {} as never,
    providerService: {} as never,
    fluxService: {} as never,
    fluxTransactionService: {} as never,
    paymentService: {} as never,
    subscriptionSync: {} as never,
    accountEvents: {} as never,
    revenuecatSubscriber: {} as never,
    appleIapVerifier: null,
    stripe: null,
    llmBilling: {} as never,
    billingService: {} as never,
    speechBilling: {} as never,
    requestLogService: {} as never,
    voicePackService: {} as never,
    displayModelService: {} as never,
    providerCatalogService: {} as never,
    productEventService: {
      track: vi.fn(async () => undefined),
    } as never,
    configKV: { getOrThrow: vi.fn(), getOptional: vi.fn(async () => 1) } as never,
    redis: redis as never,
    env: {
      API_SERVER_URL: 'https://api.airi.build',
      AUTH_SERVER_URL: 'https://api.airi.build',
      WEB_APP_URL: webAppUrl,
      TEST_AUTH_TOKEN: 'test-token',
      TEST_AUTH_USER_ID: 'user-1',
      TEST_AUTH_USER_EMAIL: 'test@example.com',
      TEST_AUTH_USER_NAME: 'Test User',
    } as never,
    otel: null,
    userDeletionService: { register: vi.fn(), softDeleteAll: vi.fn() },
    llmRouter: {
      route: vi.fn(async () => new Response('{}', { status: 200 })),
      invalidateConfig: vi.fn(),
    } as never,
    envelopeCrypto: {
      encryptKey: vi.fn(),
      decryptKey: vi.fn(),
    } as never,
  }
}

describe('business API app', () => {
  it('does not expose management routes', async () => {
    const { app } = await buildApp(createTestDeps())

    expect((await app.request('/admin')).status).toBe(404)
    expect((await app.request('/admin/users')).status).toBe(404)
    expect((await app.request('/api/admin/metrics')).status).toBe(404)
    expect((await app.request('/api/admin/graphql', { method: 'POST' })).status).toBe(404)
  })

  it('does not expose Better Auth or OIDC provider routes', async () => {
    const { app } = await buildApp(createTestDeps())

    expect((await app.request('/api/auth/get-session')).status).toBe(404)
    expect((await app.request('/api/auth/.well-known/openid-configuration')).status).toBe(404)
    expect((await app.request('/.well-known/oauth-authorization-server/api/auth')).status).toBe(404)
  })

  it('identifies itself as the resource API', async () => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/')

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ service: 'airi-api' })
  })

  it.each(['GET', 'HEAD'])('redirects email verification root landings to the product with %s', async (method) => {
    const { app } = await buildApp(createTestDeps('https://stage.example.test/'))
    const response = await app.request('/?callbackURL=https://example.com', {
      method,
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    })

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('https://stage.example.test/')
    expect(response.headers.get('vary')).toBe('Accept')
  })

  it('uses the configured product URL in JSON root and not-found hints', async () => {
    const { app } = await buildApp(createTestDeps('https://stage.example.test/'))
    const root = await app.request('/')
    const missing = await app.request('/missing')

    expect(await root.json()).toMatchObject({
      ui: 'https://stage.example.test/',
      docs: 'https://stage.example.test/docs',
    })
    expect(await missing.json()).toMatchObject({ ui: 'https://stage.example.test/' })
  })

  it.each(['application/json', 'text/html;q=0, application/json', 'application/json;profile="text/html"'])('keeps JSON clients at the API root with Accept %s', async (accept) => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/', { headers: { Accept: accept } })

    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(await response.json()).toMatchObject({ service: 'airi-api' })
  })

  it('does not redirect browser requests outside the root GET route', async () => {
    const { app } = await buildApp(createTestDeps())
    const headers = { Accept: 'text/html' }
    const unknown = await app.request('/not-an-api', { headers })
    const post = await app.request('/', { method: 'POST', headers })
    const live = await app.request('/livez', { headers })

    expect(unknown.status).toBe(404)
    expect(post.status).toBe(404)
    expect(live.status).toBe(200)
    expect(live.headers.get('location')).toBeNull()
  })

  it.each(['https://airi.moeru.ai', 'null', 'capacitor://localhost'])('answers an API preflight from %s with the bearer policy', async (origin) => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'OPTIONS',
      headers: {
        'Origin': origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
    })

    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('access-control-allow-credentials')).toBeNull()
    expect(response.headers.get('access-control-allow-headers')).toBe('authorization, content-type')
    expect(response.headers.get('access-control-max-age')).toBe('7200')
  })

  it('passes an OPTIONS request without Access-Control-Request-Method to the routes', async () => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'OPTIONS',
      headers: { Origin: 'https://airi.moeru.ai' },
    })

    // The auth guard of the route answers, so the middleware did not end the request.
    expect(response.status).toBe(401)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('access-control-allow-methods')).toBeNull()
    expect(response.headers.get('vary')).toBeNull()
  })

  it('lets clients read Retry-After from an API error response', async () => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/api/v1/openai/responses', {
      method: 'POST',
      headers: { 'Origin': 'https://airi.moeru.ai', 'Content-Type': 'application/json' },
      body: '{}',
    })

    expect(response.status).toBe(401)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('access-control-expose-headers')).toBe('Retry-After')
  })

  // ROOT CAUSE:
  //
  // The former global 1 MiB limit ran before the Responses route's auth
  // guard, so it both rejected supported inline media and inspected a large
  // unauthenticated body before returning 401.
  it('authenticates a large Responses request before applying its route limit', async () => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/api/v1/openai/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: ' '.repeat(1024 * 1024 + 1),
    })

    expect(response.status).toBe(401)
  })

  it('allows an authenticated Responses body beyond the default API limit', async () => {
    const { app } = await buildApp(createTestDeps())
    const response = await app.request('/api/v1/openai/responses', {
      method: 'POST',
      headers: { 'authorization': 'Bearer test-token', 'Content-Type': 'application/json' },
      body: ' '.repeat(1024 * 1024 + 1),
    })

    expect(response.status).toBe(400)
  })
})
