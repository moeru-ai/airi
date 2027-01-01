import type { AuthDatabase } from '../db'

import { createHash, createHmac } from 'node:crypto'

import { eq } from 'drizzle-orm'
import { decodeJwt } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as schema from '@proj-airi/auth-shared'

import { createAuth, OIDC_CLIENT_ID_ELECTRON, OIDC_CLIENT_ID_MARKET, OIDC_CLIENT_ID_POCKET, OIDC_CLIENT_ID_WEB, seedTrustedClients } from '../auth'
import { parseAuthEnv } from '../env'
import { createTestDatabase } from './mock-db'

const PUBLIC_URL = 'http://localhost:3000'
const WEB_REDIRECT_URI = 'http://localhost:5173/auth/callback'
const MARKET_REDIRECT_URI = 'https://market.example.com/auth/callback'
const SECRET = 'test-secret-test-secret-test-secret'

function signSessionCookie(token: string, secret: string): string {
  const signature = createHmac('sha256', secret).update(token).digest('base64')
  return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`
}

function createPkcePair() {
  const codeVerifier = 'a'.repeat(43)
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

describe('oauth provider resource authorization and refresh replay', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>
  let auth: ReturnType<typeof createAuth>

  beforeAll(async () => {
    db = await createTestDatabase()
    const authDb = db as unknown as AuthDatabase
    const env = parseAuthEnv({
      DATABASE_URL: 'postgres://localhost/test',
      REDIS_URL: 'redis://localhost:6379',
      PUBLIC_URL,
      BETTER_AUTH_SECRET: SECRET,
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
      AUTH_MARKET_REDIRECT_URIS: MARKET_REDIRECT_URI,
    })

    await seedTrustedClients(authDb, env)
    auth = createAuth(authDb, env, {
      send: vi.fn(),
      sendVerification: vi.fn(),
      sendPasswordReset: vi.fn(),
      sendMagicLink: vi.fn(),
      sendChangeEmailConfirmation: vi.fn(),
      sendDeleteAccountVerification: vi.fn(),
    })
  })

  beforeEach(async () => {
    await db.delete(schema.oauthAccessToken)
    await db.delete(schema.oauthRefreshToken)
    await db.delete(schema.oauthConsent)
    await db.delete(schema.verification)
    await db.delete(schema.session)
    await db.delete(schema.user)

    await db.insert(schema.user).values({
      id: 'user-1',
      name: 'User One',
      email: 'user@example.com',
      emailVerified: true,
    })
    await db.insert(schema.session).values({
      id: 'session-1',
      token: 'session-token-1',
      userId: 'user-1',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    })
  })

  afterAll(async () => {
    await db.$client.close()
  })

  async function issueInitialTokens() {
    const { codeVerifier, codeChallenge } = createPkcePair()
    const authorizeUrl = new URL('/api/auth/oauth2/authorize', PUBLIC_URL)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('client_id', OIDC_CLIENT_ID_WEB)
    authorizeUrl.searchParams.set('redirect_uri', WEB_REDIRECT_URI)
    authorizeUrl.searchParams.set('scope', 'openid profile email offline_access')
    authorizeUrl.searchParams.set('state', 'state-1')
    authorizeUrl.searchParams.set('code_challenge', codeChallenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('resource', PUBLIC_URL)

    const authorizeResponse = await auth.handler(new Request(authorizeUrl.toString(), {
      headers: {
        cookie: signSessionCookie('session-token-1', SECRET),
      },
    }))

    expect(authorizeResponse.status).toBe(302)
    const location = authorizeResponse.headers.get('location')
    expect(location).toBeTruthy()
    const callbackUrl = new URL(location!)
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(WEB_REDIRECT_URI)
    const code = callbackUrl.searchParams.get('code')
    expect(code).toBeTruthy()

    const tokenResponse = await auth.handler(new Request(`${PUBLIC_URL}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        redirect_uri: WEB_REDIRECT_URI,
        client_id: OIDC_CLIENT_ID_WEB,
        code_verifier: codeVerifier,
        resource: PUBLIC_URL,
      }).toString(),
    }))

    expect(tokenResponse.status).toBe(200)
    return await tokenResponse.json() as {
      access_token: string
      refresh_token: string
      id_token?: string
    }
  }

  async function postRefresh(refreshToken: string, resource = PUBLIC_URL) {
    return await auth.handler(new Request(`${PUBLIC_URL}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: OIDC_CLIENT_ID_WEB,
        resource,
      }).toString(),
    }))
  }

  it('authorizes first-party resource tokens and replays rotated refresh responses within the 30s window', async () => {
    const initial = await issueInitialTokens()
    expect(decodeJwt(initial.access_token).aud).toContain(PUBLIC_URL)
    expect(initial.refresh_token).toBeTruthy()

    const firstRefresh = await postRefresh(initial.refresh_token)
    expect(firstRefresh.status).toBe(200)
    const rotated = await firstRefresh.json() as { access_token: string, refresh_token: string }
    expect(decodeJwt(rotated.access_token).aud).toContain(PUBLIC_URL)
    expect(rotated.refresh_token).toBeTruthy()
    expect(rotated.refresh_token).not.toBe(initial.refresh_token)

    // Replaying the just-rotated refresh token within 30s returns the cached response
    // instead of deleting the token family.
    const replayRefresh = await postRefresh(initial.refresh_token)
    expect(replayRefresh.status).toBe(200)
    const replayed = await replayRefresh.json() as { access_token: string, refresh_token: string }
    expect(replayed.refresh_token).toBe(rotated.refresh_token)

    // The rotated refresh token stays valid after the grace-period replay.
    const followUpRefresh = await postRefresh(rotated.refresh_token)
    expect(followUpRefresh.status).toBe(200)
    const next = await followUpRefresh.json() as { access_token: string, refresh_token: string }
    expect(decodeJwt(next.access_token).aud).toContain(PUBLIC_URL)
    expect(next.refresh_token).not.toBe(rotated.refresh_token)
  })

  it('refreshes a legacy 1.6.x refresh token row whose resources column is null', async () => {
    const initial = await issueInitialTokens()
    await db
      .update(schema.oauthRefreshToken)
      .set({ resources: null })
      .where(eq(schema.oauthRefreshToken.userId, 'user-1'))

    const refreshed = await postRefresh(initial.refresh_token)
    expect(refreshed.status).toBe(200)
    const body = await refreshed.json() as { access_token: string, refresh_token: string }
    expect(decodeJwt(body.access_token).aud).toContain(PUBLIC_URL)
    expect(body.refresh_token).toBeTruthy()
  })

  it('rejects an unconfigured resource target with invalid_target', async () => {
    const { codeChallenge } = createPkcePair()
    const authorizeUrl = new URL('/api/auth/oauth2/authorize', PUBLIC_URL)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('client_id', OIDC_CLIENT_ID_WEB)
    authorizeUrl.searchParams.set('redirect_uri', WEB_REDIRECT_URI)
    authorizeUrl.searchParams.set('scope', 'openid profile email offline_access')
    authorizeUrl.searchParams.set('state', 'state-bad-resource')
    authorizeUrl.searchParams.set('code_challenge', codeChallenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('resource', 'https://unconfigured.example.com')

    const response = await auth.handler(new Request(authorizeUrl.toString(), {
      headers: {
        cookie: signSessionCookie('session-token-1', SECRET),
      },
    }))

    expect(response.status).toBe(302)
    const location = response.headers.get('location')
    expect(location).toContain('error=invalid_target')
  })

  it.each([
    [OIDC_CLIENT_ID_WEB, 'https://airi.moeru.ai/auth/callback'],
    [OIDC_CLIENT_ID_WEB, 'http://localhost:5173/auth/callback'],
    [OIDC_CLIENT_ID_ELECTRON, `${PUBLIC_URL}/api/auth/oidc/electron-callback`],
    [OIDC_CLIENT_ID_POCKET, 'capacitor://localhost/auth/callback'],
    [OIDC_CLIENT_ID_POCKET, 'ai.moeru.airi-pocket://links/auth/callback'],
    [OIDC_CLIENT_ID_MARKET, MARKET_REDIRECT_URI],
  ])('authorizes trusted client %s for redirect URI %s', async (clientId, redirectUri) => {
    const { codeChallenge } = createPkcePair()
    const authorizeUrl = new URL('/api/auth/oauth2/authorize', PUBLIC_URL)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('client_id', clientId)
    authorizeUrl.searchParams.set('redirect_uri', redirectUri)
    authorizeUrl.searchParams.set('scope', 'openid profile email offline_access')
    authorizeUrl.searchParams.set('state', 'state-client-check')
    authorizeUrl.searchParams.set('code_challenge', codeChallenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('resource', PUBLIC_URL)

    const response = await auth.handler(new Request(authorizeUrl.toString(), {
      headers: {
        cookie: signSessionCookie('session-token-1', SECRET),
      },
    }))

    expect(response.status).toBe(302)
    const location = response.headers.get('location')
    expect(location).toBeTruthy()
    const parsed = new URL(location!)
    expect(location!.startsWith(redirectUri)).toBe(true)
    expect(parsed.searchParams.get('code')).toBeTruthy()
  })
})
