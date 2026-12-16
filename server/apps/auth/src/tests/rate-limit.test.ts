import type { HonoEnv } from '../routes'

import { createHmac } from 'node:crypto'

import { useLogger } from '@guiiai/logg'
import { serve } from '@hono/node-server'
import { createErrorHandler } from '@proj-airi/backend-shared/http'
import { createInternalRequestVerifier, INTERNAL_SERVICES } from '@proj-airi/backend-shared/internal-auth'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

import { createAuthRoutes } from '../routes'

const TEST_AUTH_SECRET = 'test-better-auth-secret-value-for-rate-limit'

function buildSignedSessionCookie(token: string, secret = TEST_AUTH_SECRET): string {
  const sig = createHmac('sha256', secret).update(token).digest('base64')
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

async function createApp(trustedProxy?: 'railway') {
  const routes = await createAuthRoutes({
    auth: {
      handler: vi.fn(async () => new Response(null, { status: 200 })),
      api: { getSession: vi.fn(async () => null) },
    } as unknown as Parameters<typeof createAuthRoutes>[0]['auth'],
    db: {} as unknown as Parameters<typeof createAuthRoutes>[0]['db'],
    env: {
      PUBLIC_URL: 'https://api.airi.build',
      AUTH_UI_URL: 'https://accounts.airi.build/ui',
      ADDITIONAL_TRUSTED_ORIGINS: [],
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      RATE_LIMIT_TRUSTED_PROXY: trustedProxy,
    } as unknown as Parameters<typeof createAuthRoutes>[0]['env'],
    internalAuthVerifier: createInternalRequestVerifier({
      audience: INTERNAL_SERVICES.AUTH,
      callers: [],
    }),
    socialAuthorization: { revokeForUser: vi.fn(async () => {}) },
    accountEvents: { publish: vi.fn(async () => '1-0') },
    rateLimitMetrics: null,
  })

  return new Hono<HonoEnv>()
    .onError(createErrorHandler(useLogger('test')))
    .route('/', routes)
}

async function listen(app: Hono<HonoEnv>, hostname = '127.0.0.1') {
  const server = serve({ fetch: app.fetch, port: 0, hostname })
  const port = await new Promise<number>((resolve) => {
    server.once('listening', () => {
      const address = server.address()
      if (address && typeof address === 'object')
        resolve(address.port)
    })
  })

  return {
    origin: `http://${hostname.includes(':') ? `[${hostname}]` : hostname}:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    }),
  }
}

function request(origin: string, clientAddress: string) {
  return fetch(`${origin}/api/auth/get-session`, {
    headers: {
      'connection': 'close',
      'x-real-ip': clientAddress,
    },
  })
}

describe('auth API rate limiting behind Railway', () => {
  it('uses one fixed 20-request bucket when proxy trust is disabled', async () => {
    const server = await listen(await createApp())

    try {
      for (let index = 0; index < 20; index += 1)
        expect((await request(server.origin, `203.0.113.${index + 1}`)).status).toBe(200)

      expect((await request(server.origin, '203.0.113.21')).status).toBe(429)
    }
    finally {
      await server.close()
    }
  })

  it('keeps the RateLimit headers and the JSON error body on a blocked request', async () => {
    const server = await listen(await createApp())

    try {
      for (let index = 0; index < 20; index += 1)
        await request(server.origin, '203.0.113.1')

      const blocked = await request(server.origin, '203.0.113.1')

      expect(blocked.status).toBe(429)
      expect(blocked.headers.get('ratelimit-remaining')).toBe('0')
      expect(blocked.headers.get('retry-after')).not.toBeNull()
      expect(await blocked.json()).toEqual({ error: 'TOO_MANY_REQUESTS', message: 'Too many requests' })
    }
    finally {
      await server.close()
    }
  })

  it('uses the forwarded client IP over an IPv6 gateway socket', async () => {
    // ROOT CAUSE: proxy trust was inferred from PUBLIC_URL, so moving the
    // public custom domain to Caddy first disabled X-Real-IP. The replacement
    // then allowed only IPv4 proxy sockets, while Railway connected Caddy to
    // ts-api over private IPv6, so callers still shared the Caddy socket bucket.
    // AFTER: the explicit deployment setting owns proxy trust; the middleware
    // validates X-Real-IP without coupling it to the proxy transport family.
    const server = await listen(await createApp('railway'), '::1')

    try {
      for (let index = 0; index < 20; index += 1)
        expect((await request(server.origin, '203.0.113.10')).status).toBe(200)

      expect((await request(server.origin, '203.0.113.10')).status).toBe(429)
      expect((await request(server.origin, '203.0.113.11')).status).toBe(200)
    }
    finally {
      await server.close()
    }
  })

  it('isolates verified signed session cookies into per-session 120/min buckets behind a shared proxy IP', async () => {
    const server = await listen(await createApp('railway'))

    try {
      const sharedEdgeIp = '198.51.100.77'
      const userACookie = `ph_posthog=1; ${buildSignedSessionCookie('session-token-user-a')}`
      const userBCookie = buildSignedSessionCookie('session-token-user-b')

      // Exhaust the unauthenticated 20/min IP bucket on the shared proxy IP first.
      for (let index = 0; index < 20; index += 1)
        expect((await request(server.origin, sharedEdgeIp)).status).toBe(200)
      expect((await request(server.origin, sharedEdgeIp)).status).toBe(429)

      // Valid signed session cookies still succeed on their own per-session 120/min buckets.
      for (let index = 0; index < 25; index += 1) {
        const resA = await fetch(`${server.origin}/api/auth/get-session`, {
          headers: { 'connection': 'close', 'x-real-ip': sharedEdgeIp, 'cookie': userACookie },
        })
        expect(resA.status).toBe(200)
        expect(resA.headers.get('ratelimit-limit')).toBe('120')
      }

      const resB = await fetch(`${server.origin}/api/auth/get-session`, {
        headers: { 'connection': 'close', 'x-real-ip': sharedEdgeIp, 'cookie': userBCookie },
      })
      expect(resB.status).toBe(200)
      expect(resB.headers.get('ratelimit-remaining')).toBe('119')

      // A forged session cookie cannot bypass the exhausted 20/min IP bucket.
      const forged = await fetch(`${server.origin}/api/auth/get-session`, {
        headers: {
          'connection': 'close',
          'x-real-ip': sharedEdgeIp,
          'cookie': buildSignedSessionCookie('session-token-forged', 'wrong-secret'),
        },
      })
      expect(forged.status).toBe(429)
    }
    finally {
      await server.close()
    }
  })

  it('gives /api/auth/bff/exchange its own 120/min bucket separate from the 20/min auth.api bucket', async () => {
    const server = await listen(await createApp('railway'))

    try {
      const sharedEdgeIp = '198.51.100.88'
      for (let index = 0; index < 20; index += 1)
        expect((await request(server.origin, sharedEdgeIp)).status).toBe(200)
      expect((await request(server.origin, sharedEdgeIp)).status).toBe(429)

      for (let index = 0; index < 120; index += 1) {
        const exchangeRes = await fetch(`${server.origin}/api/auth/bff/exchange`, {
          method: 'POST',
          headers: { 'connection': 'close', 'x-real-ip': sharedEdgeIp, 'content-type': 'application/json' },
          body: '{}',
        })
        expect(exchangeRes.status).toBe(200)
      }

      const blockedExchange = await fetch(`${server.origin}/api/auth/bff/exchange`, {
        method: 'POST',
        headers: { 'connection': 'close', 'x-real-ip': sharedEdgeIp, 'content-type': 'application/json' },
        body: '{}',
      })
      expect(blockedExchange.status).toBe(429)
      expect(blockedExchange.headers.get('ratelimit-limit')).toBe('120')
      expect(blockedExchange.headers.get('ratelimit-remaining')).toBe('0')
    }
    finally {
      await server.close()
    }
  })
})
