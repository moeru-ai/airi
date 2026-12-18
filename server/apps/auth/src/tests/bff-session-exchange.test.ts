import type { AuthDatabase } from '../db'

import { createHash, createHmac } from 'node:crypto'

import { betterAuth } from 'better-auth'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as schema from '@proj-airi/auth-shared'

import { createAuth } from '../auth'
import { parseAuthEnv } from '../env'
import { createTestDatabase } from './mock-db'

function signSessionCookie(token: string, secret: string): string {
  const sig = createHmac('sha256', secret).update(token).digest('base64')
  return encodeURIComponent(`${token}.${sig}`)
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

describe('bff session exchange plugin', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>
  let auth: Pick<ReturnType<typeof betterAuth>, 'handler'>
  const secret = 'test-secret-test-secret-test-secret'
  const verifier = 'a'.repeat(64)
  const challenge = sha256Base64Url(verifier)
  const redirectUri = 'https://airi.moeru.ai/bff/auth/callback'

  beforeAll(async () => {
    db = await createTestDatabase()
    // PGlite and node-postgres share the Drizzle adapter contract in handler tests.
    const authDb = db as unknown as AuthDatabase
    const env = parseAuthEnv({
      DATABASE_URL: 'postgres://localhost/test',
      REDIS_URL: 'redis://localhost:6379',
      PUBLIC_URL: 'https://api.airi.build',
      BETTER_AUTH_SECRET: secret,
      INTERNAL_AUTH_PUBLIC_JWKS: JSON.stringify({
        keys: [{
          kty: 'OKP',
          crv: 'Ed25519',
          x: 'md5rIwg--IbJSmcfFHfajWP-ZVnjQGFTbpduK8-kTQM',
          kid: 'test-api-1',
          use: 'sig',
          alg: 'EdDSA',
        }],
      }),
      AUTH_GOOGLE_CLIENT_ID: 'google-client',
      AUTH_GOOGLE_CLIENT_SECRET: 'google-secret',
      AUTH_GITHUB_CLIENT_ID: 'github-client',
      AUTH_GITHUB_CLIENT_SECRET: 'github-secret',
    })
    const configured = createAuth(authDb, env, {
      send: vi.fn(),
      sendVerification: vi.fn(),
      sendPasswordReset: vi.fn(),
      sendMagicLink: vi.fn(),
      sendChangeEmailConfirmation: vi.fn(),
      sendDeleteAccountVerification: vi.fn(),
    })
    auth = betterAuth({
      ...configured.options,
      advanced: { ...configured.options.advanced, disableOriginCheck: false },
    })
  })

  beforeEach(async () => {
    await db.delete(schema.verification)
    await db.delete(schema.session)
    await db.delete(schema.user)
    await db.insert(schema.user).values({
      id: 'user-1',
      name: 'Ada',
      email: 'ada@example.com',
      emailVerified: true,
    })
    await db.insert(schema.session).values({
      id: 'sess-1',
      token: 'sess-token-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
  })

  afterAll(async () => {
    await db.$client.close()
  })

  it('redirects unauthenticated callers to the standalone Auth UI with bff continuation params', async () => {
    const url = new URL('/api/auth/bff/authorize', 'https://api.airi.build')
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('state', 'state-12345678')
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('provider', 'github')

    const res = await auth.handler(new Request(url))
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.origin).toBe('https://accounts.airi.build')
    expect(location.pathname).toBe('/ui/sign-in')
    expect(location.searchParams.get('bff')).toBe('1')
    expect(location.searchParams.get('redirect_uri')).toBe(redirectUri)
    expect(location.searchParams.get('provider')).toBe('github')
    expect(location.searchParams.get('api_server_url')).toBe('https://api.airi.build')
  })

  it('rejects untrusted redirect URIs and wrong paths', async () => {
    for (const badRedirect of [
      'https://evil.example/api/auth/callback',
      'https://evil.example/bff/auth/callback',
      'https://airi.moeru.ai/api/auth/callback/google',
      'https://airi.moeru.ai/auth/callback',
    ]) {
      const url = new URL('/api/auth/bff/authorize', 'https://api.airi.build')
      url.searchParams.set('redirect_uri', badRedirect)
      url.searchParams.set('state', 'state-12345678')
      url.searchParams.set('code_challenge', challenge)
      url.searchParams.set('code_challenge_method', 'S256')

      const res = await auth.handler(new Request(url))
      expect(res.status).toBe(400)
    }
  })

  it('supports canonical /api/auth/callback and rejects cross-path exchange mismatches', async () => {
    const canonicalRedirectUri = 'https://airi.moeru.ai/api/auth/callback'
    const cookie = `__Secure-better-auth.session_token=${signSessionCookie('sess-token-1', secret)}`
    const authorizeUrl = new URL('/api/auth/bff/authorize', 'https://api.airi.build')
    authorizeUrl.searchParams.set('redirect_uri', canonicalRedirectUri)
    authorizeUrl.searchParams.set('state', 'state-12345678')
    authorizeUrl.searchParams.set('code_challenge', challenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')

    const authRes = await auth.handler(new Request(authorizeUrl, { headers: { cookie } }))
    expect(authRes.status).toBe(302)
    const callbackUrl = new URL(authRes.headers.get('location')!)
    expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(canonicalRedirectUri)
    const code = callbackUrl.searchParams.get('code')!

    const exchangeRes = await auth.handler(new Request('https://api.airi.build/api/auth/bff/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'https://airi.moeru.ai',
      },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri: canonicalRedirectUri }),
    }))
    expect(exchangeRes.status).toBe(200)
    expect(exchangeRes.headers.getSetCookie().some(c => c.startsWith('__Secure-better-auth.session_token='))).toBe(true)

    // Authorizing for /api/auth/callback must not exchange under /bff/auth/callback.
    const secondAuthRes = await auth.handler(new Request(authorizeUrl, { headers: { cookie } }))
    const code2 = new URL(secondAuthRes.headers.get('location')!).searchParams.get('code')!
    const mismatchRes = await auth.handler(new Request('https://api.airi.build/api/auth/bff/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'https://airi.moeru.ai',
      },
      body: JSON.stringify({ code: code2, codeVerifier: verifier, redirectUri }),
    }))
    expect(mismatchRes.status).toBe(400)
  })

  it('issues a single-use code for an authenticated cookie session and exchanges it for a signed session cookie', async () => {
    const cookie = `__Secure-better-auth.session_token=${signSessionCookie('sess-token-1', secret)}`
    const authorizeUrl = new URL('/api/auth/bff/authorize', 'https://api.airi.build')
    authorizeUrl.searchParams.set('redirect_uri', redirectUri)
    authorizeUrl.searchParams.set('state', 'state-12345678')
    authorizeUrl.searchParams.set('code_challenge', challenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')

    const authRes = await auth.handler(new Request(authorizeUrl, { headers: { cookie } }))
    expect(authRes.status).toBe(302)
    const callbackUrl = new URL(authRes.headers.get('location')!)
    expect(`${callbackUrl.origin}${callbackUrl.pathname}`).toBe(redirectUri)
    expect(callbackUrl.searchParams.get('state')).toBe('state-12345678')
    const code = callbackUrl.searchParams.get('code')!
    expect(code.length).toBeGreaterThan(20)

    const exchangeRes = await auth.handler(new Request('https://api.airi.build/api/auth/bff/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'https://airi.moeru.ai',
      },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri }),
    }))
    expect(exchangeRes.status).toBe(200)
    const setCookies = exchangeRes.headers.getSetCookie()
    expect(setCookies.some(c => c.startsWith('__Secure-better-auth.session_token='))).toBe(true)

    // Replay of the same single-use code must fail.
    const replayRes = await auth.handler(new Request('https://api.airi.build/api/auth/bff/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'origin': 'https://airi.moeru.ai',
      },
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri }),
    }))
    expect(replayRes.status).toBe(400)
  })

  it('rejects exchange when PKCE verifier fails or user was banned after authorize', async () => {
    const cookie = `__Secure-better-auth.session_token=${signSessionCookie('sess-token-1', secret)}`
    const authorizeUrl = new URL('/api/auth/bff/authorize', 'https://api.airi.build')
    authorizeUrl.searchParams.set('redirect_uri', redirectUri)
    authorizeUrl.searchParams.set('state', 'state-12345678')
    authorizeUrl.searchParams.set('code_challenge', challenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')

    const firstRes = await auth.handler(new Request(authorizeUrl, { headers: { cookie } }))
    const code1 = new URL(firstRes.headers.get('location')!).searchParams.get('code')!
    const badVerifierRes = await auth.handler(new Request('https://api.airi.build/api/auth/bff/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'https://airi.moeru.ai' },
      body: JSON.stringify({ code: code1, codeVerifier: 'b'.repeat(64), redirectUri }),
    }))
    expect(badVerifierRes.status).toBe(400)

    const secondRes = await auth.handler(new Request(authorizeUrl, { headers: { cookie } }))
    const code2 = new URL(secondRes.headers.get('location')!).searchParams.get('code')!
    await db.update(schema.user).set({ banned: true }).where(eq(schema.user.id, 'user-1'))
    const bannedRes = await auth.handler(new Request('https://api.airi.build/api/auth/bff/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'https://airi.moeru.ai' },
      body: JSON.stringify({ code: code2, codeVerifier: verifier, redirectUri }),
    }))
    expect(bannedRes.status).toBe(401)
  })
})
