import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import * as schema from '@proj-airi/auth-shared'

import { steam } from '../plugins/steam'
import { createTestDatabase } from './mock-db'

const { ofetchMock, steamLogError } = vi.hoisted(() => ({
  ofetchMock: vi.fn(),
  steamLogError: vi.fn(),
}))

vi.mock('ofetch', () => ({
  ofetch: ofetchMock,
}))

vi.mock('@guiiai/logg', () => ({
  useLogger: () => ({
    useGlobalConfig: () => ({
      error: steamLogError,
    }),
  }),
}))

/** Test fixture: arbitrary valid-format SteamID64 used in fake OpenID callbacks. */
const STEAM_ID = '76561198012345678'
const STEAM_WEB_API_KEY = 'test-steam-web-api-key'
const STEAM_AVATAR_URL = 'https://avatars.steamstatic.com/test_full.jpg'

/**
 * Merges `Set-Cookie` headers from one or more responses into a single
 * `Cookie` header value, later sources overriding earlier ones by name.
 *
 * Tests call `auth.handler` directly with no shared cookie jar, so they
 * must forward cookies themselves; real browsers carry them automatically
 * across the Steam round trip since they're same-site.
 *
 * `Headers.get('set-cookie')` comma-joins repeated headers, which breaks on
 * cookies whose own attributes contain commas (e.g. `Expires=Thu, 01...`);
 * `getSetCookie()` returns each header value un-mangled. Merging by name
 * (not just concatenating) matters here because the callback response both
 * clears the spent `better-auth.state` cookie (empty value) and, on a later
 * `/link/steam` call, sets a *new* `better-auth.state` for the next round
 * trip — a naive concatenation would send both, and cookie-header parsers
 * are free to keep whichever duplicate they see first.
 */
function forwardableCookieHeader(...headerSources: Headers[]): string {
  const cookies = new Map<string, string>()
  for (const headers of headerSources) {
    for (const setCookie of headers.getSetCookie()) {
      const [nameValue] = setCookie.split(';')
      const [name, value] = nameValue.split('=')
      cookies.set(name, value)
    }
  }
  return Array.from(cookies.entries()).map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Builds a fake Steam OpenID `id_res` callback query, as if Steam redirected the browser here. */
function buildCallbackQuery(state: string, steamId = STEAM_ID, overrides: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    state,
    'openid.mode': 'id_res',
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.op_endpoint': 'https://steamcommunity.com/openid/login',
    'openid.claimed_id': `https://steamcommunity.com/openid/id/${steamId}`,
    'openid.identity': `https://steamcommunity.com/openid/id/${steamId}`,
    'openid.return_to': `http://localhost/api/auth/steam/callback?state=${encodeURIComponent(state)}`,
    'openid.response_nonce': '2026-07-31T00:00:00Zxxxxx',
    'openid.assoc_handle': 'test-handle',
    'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle',
    'openid.sig': 'test-signature',
    ...overrides,
  })
  return params.toString()
}

async function createTestAuth(webApiKey = '') {
  const db = await createTestDatabase()
  return betterAuth({
    database: drizzleAdapter(db, { provider: 'pg', schema }),
    secret: 'test-secret',
    baseURL: 'http://localhost',
    plugins: [steam({ webApiKey })],
  })
}

function mockSteamProfile(mode: 'ok' | 'fail') {
  ofetchMock.mockImplementation(async (request: string) => {
    const target = request
    if (target.includes('GetPlayerSummaries')) {
      if (mode === 'fail')
        throw new Error(`GET ${target}`)
      const steamId = new URL(target).searchParams.get('steamids')
      return {
        response: {
          players: [{
            steamid: steamId,
            personaname: `Player ${steamId}`,
            avatarfull: STEAM_AVATAR_URL,
          }],
        },
      }
    }
    return 'ns:http://specs.openid.net/auth/2.0\nis_valid:true'
  })
}

function playerSummaryCallCount(): number {
  return ofetchMock.mock.calls.filter(([url]) => String(url).includes('GetPlayerSummaries')).length
}

describe('steam auth plugin', () => {
  let auth: Awaited<ReturnType<typeof createTestAuth>>
  let profileAuth: Awaited<ReturnType<typeof createTestAuth>>

  beforeAll(async () => {
    auth = await createTestAuth()
    profileAuth = await createTestAuth(STEAM_WEB_API_KEY)
  })

  afterEach(() => {
    ofetchMock.mockReset()
    steamLogError.mockReset()
  })

  // NOTICE:
  // We mock `ofetch` at the external Steam boundary instead of hitting the
  // real steamcommunity.com endpoint, keeping this test hermetic and fast.
  // Root cause of picking dumb mode over signature verification: see the
  // plugin's own doc comment in ./steam.ts.
  function mockSteamVerification(isValid: boolean) {
    ofetchMock.mockResolvedValue(`ns:http://specs.openid.net/auth/2.0\nis_valid:${isValid}`)
  }

  it('redirects to the Steam OpenID login URL on sign-in start', async () => {
    const response = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })

    const url = new URL(response.response.url)
    expect(url.origin + url.pathname).toBe('https://steamcommunity.com/openid/login')
    expect(url.searchParams.get('openid.mode')).toBe('checkid_setup')
    expect(url.searchParams.get('openid.realm')).toBe('http://localhost')
    expect(url.searchParams.get('openid.return_to')).toContain('/steam/callback?state=')
  })

  it('skips the automatic redirect when disableRedirect is set', async () => {
    const { response } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile', disableRedirect: true },
      returnHeaders: true,
    })

    expect(response.redirect).toBe(false)
  })

  it('creates a user with a placeholder email on first sign-in and reuses the same account on later sign-ins', async () => {
    mockSteamVerification(true)
    const context = await auth.$context

    const { response: startResponse, headers: startHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    const callbackResponse = await auth.handler(
      new Request(`http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState)}`, {
        headers: { cookie: forwardableCookieHeader(startHeaders) },
      }),
    )

    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toBe('http://localhost/ui/profile')
    expect(callbackResponse.headers.get('set-cookie')).toMatch(/better-auth\.session_token=/)

    const account = await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: STEAM_ID })
    expect(account).not.toBeNull()
    const user = await context.internalAdapter.findUserById(account!.userId)
    expect(user?.email).toBe(`${STEAM_ID}@steam.placeholder.local`)
    expect(user?.emailVerified).toBe(true)

    const { response: secondStart, headers: secondStartHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const secondState = new URL(new URL(secondStart.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    await auth.handler(new Request(`http://localhost/api/auth/steam/callback?${buildCallbackQuery(secondState)}`, {
      headers: { cookie: forwardableCookieHeader(secondStartHeaders) },
    }))

    const accountAfterSecondSignIn = await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: STEAM_ID })
    expect(accountAfterSecondSignIn?.userId).toBe(account?.userId)
  })

  it('redirects to an error URL when Steam verification fails', async () => {
    mockSteamVerification(false)

    const { response: startResponse, headers: startHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    const otherSteamId = '76561198099999999'
    const callbackResponse = await auth.handler(
      new Request(`http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState, otherSteamId)}`, {
        headers: { cookie: forwardableCookieHeader(startHeaders) },
      }),
    )

    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toContain('error=steam_openid_verification_failed')
  })

  it('rejects an assertion whose signed return_to points to another site', async () => {
    mockSteamVerification(true)
    const context = await auth.$context
    const steamId = '76561198066666666'

    const { response: startResponse, headers: startHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    const callbackResponse = await auth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState, steamId, {
        'openid.return_to': 'https://example.com/steam/callback',
      })}`,
      { headers: { cookie: forwardableCookieHeader(startHeaders) } },
    ))

    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toContain('error=steam_openid_return_to_mismatch')
    expect(callbackResponse.headers.getSetCookie().some(cookie => cookie.startsWith('better-auth.session_token='))).toBe(false)
    expect(ofetchMock).not.toHaveBeenCalled()
    expect(await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: steamId })).toBeNull()
  })

  it('rejects an assertion whose signed return_to carries a different state', async () => {
    mockSteamVerification(true)
    const context = await auth.$context
    const steamId = '76561198077777777'

    const { response: startResponse, headers: startHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    const callbackResponse = await auth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState, steamId, {
        'openid.return_to': 'http://localhost/api/auth/steam/callback?state=other-state',
      })}`,
      { headers: { cookie: forwardableCookieHeader(startHeaders) } },
    ))

    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toContain('error=steam_openid_return_to_mismatch')
    expect(ofetchMock).not.toHaveBeenCalled()
    expect(await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: steamId })).toBeNull()
  })

  it('rejects an assertion whose signed list does not cover return_to', async () => {
    mockSteamVerification(true)
    const context = await auth.$context
    const steamId = '76561198010101010'

    const { response: startResponse, headers: startHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    const callbackResponse = await auth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState, steamId, {
        'openid.signed': 'signed,op_endpoint,claimed_id,identity,response_nonce,assoc_handle',
      })}`,
      { headers: { cookie: forwardableCookieHeader(startHeaders) } },
    ))

    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toContain('error=steam_openid_assertion_invalid')
    expect(ofetchMock).not.toHaveBeenCalled()
    expect(await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: steamId })).toBeNull()
  })

  it('sets a 10-second timeout for Steam callback verification', async () => {
    mockSteamVerification(true)

    const { response: startResponse, headers: startHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!

    await auth.handler(
      new Request(`http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState)}`, {
        headers: { cookie: forwardableCookieHeader(startHeaders) },
      }),
    )

    expect(ofetchMock).toHaveBeenCalledWith(
      'https://steamcommunity.com/openid/login',
      expect.objectContaining({
        method: 'POST',
        responseType: 'text',
        timeout: 10_000,
      }),
    )
  })

  it('links a second Steam account to the signed-in user without creating a new user or reading the profile again', async () => {
    mockSteamProfile('ok')
    const context = await profileAuth.$context

    // Sign in as a fresh user via Steam first, to get a session cookie to link against.
    const primarySteamId = '76561198011111111'
    const { response: primaryStart, headers: primaryStartHeaders } = await profileAuth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const primaryState = new URL(new URL(primaryStart.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    const primaryCallback = await profileAuth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(primaryState, primarySteamId)}`,
      { headers: { cookie: forwardableCookieHeader(primaryStartHeaders) } },
    ))
    const sessionCookie = forwardableCookieHeader(primaryCallback.headers)
    const primaryUserId = (await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: primarySteamId }))!.userId

    // Now link a second Steam account to that same session.
    const secondSteamId = '76561198022222222'
    const { response: linkStart, headers: linkStartHeaders } = await profileAuth.api.linkSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      headers: { cookie: sessionCookie },
      returnHeaders: true,
    })
    const linkState = new URL(new URL(linkStart.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    const linkCallback = await profileAuth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(linkState, secondSteamId)}`,
      { headers: { cookie: forwardableCookieHeader(primaryCallback.headers, linkStartHeaders) } },
    ))

    expect(linkCallback.status).toBe(302)
    expect(linkCallback.headers.get('location')).toBe('http://localhost/ui/profile')

    const linkedAccount = await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: secondSteamId })
    expect(linkedAccount?.userId).toBe(primaryUserId)
    const user = await context.internalAdapter.findUserById(primaryUserId)
    expect(user?.name).toBe(`Player ${primarySteamId}`)
    expect(user?.image).toBe(STEAM_AVATAR_URL)
    expect(playerSummaryCallCount()).toBe(1)
  })

  it('refuses to link a Steam account that already belongs to a different user', async () => {
    mockSteamVerification(true)
    const context = await auth.$context

    const claimedSteamId = '76561198033333333'
    const claimingUserId = (await context.internalAdapter.createUser({
      email: 'someone-else@example.com',
      emailVerified: true,
      name: 'Someone Else',
    }, { method: 'test' })).id
    await context.internalAdapter.linkAccount({
      userId: claimingUserId,
      providerId: 'steam',
      accountId: claimedSteamId,
    })

    // A second, unrelated user tries to link the same Steam account.
    const { response: primaryStart, headers: primaryStartHeaders } = await auth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const primarySteamId = '76561198044444444'
    const primaryState = new URL(new URL(primaryStart.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    const primaryCallback = await auth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(primaryState, primarySteamId)}`,
      { headers: { cookie: forwardableCookieHeader(primaryStartHeaders) } },
    ))
    const sessionCookie = forwardableCookieHeader(primaryCallback.headers)

    const { response: linkStart, headers: linkStartHeaders } = await auth.api.linkSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      headers: { cookie: sessionCookie },
      returnHeaders: true,
    })
    const linkState = new URL(new URL(linkStart.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    const linkCallback = await auth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(linkState, claimedSteamId)}`,
      { headers: { cookie: forwardableCookieHeader(primaryCallback.headers, linkStartHeaders) } },
    ))

    expect(linkCallback.status).toBe(302)
    expect(linkCallback.headers.get('location')).toContain('error=account_already_linked_to_different_user')

    const stillClaimingUser = await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: claimedSteamId })
    expect(stillClaimingUser?.userId).toBe(claimingUserId)
  })

  it('stores the Steam persona name and avatar on first sign-in and does not read the profile again', async () => {
    mockSteamProfile('ok')
    const context = await profileAuth.$context
    const steamId = '76561198055555555'

    const { response: startResponse, headers: startHeaders } = await profileAuth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    const callbackResponse = await profileAuth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState, steamId)}`,
      { headers: { cookie: forwardableCookieHeader(startHeaders) } },
    ))

    expect(callbackResponse.status).toBe(302)
    const account = await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: steamId })
    const user = await context.internalAdapter.findUserById(account!.userId)
    expect(user?.name).toBe(`Player ${steamId}`)
    expect(user?.image).toBe(STEAM_AVATAR_URL)
    expect(playerSummaryCallCount()).toBe(1)

    const { response: secondStart, headers: secondStartHeaders } = await profileAuth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const secondState = new URL(new URL(secondStart.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    await profileAuth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(secondState, steamId)}`,
      { headers: { cookie: forwardableCookieHeader(secondStartHeaders) } },
    ))

    expect(playerSummaryCallCount()).toBe(1)
  })

  it('creates a placeholder user when the Steam profile request fails', async () => {
    mockSteamProfile('fail')
    const context = await profileAuth.$context
    const steamId = '76561198088888888'

    const { response: startResponse, headers: startHeaders } = await profileAuth.api.signInSteam({
      body: { callbackURL: 'http://localhost/ui/profile' },
      returnHeaders: true,
    })
    const returnToState = new URL(new URL(startResponse.url).searchParams.get('openid.return_to')!).searchParams.get('state')!
    const callbackResponse = await profileAuth.handler(new Request(
      `http://localhost/api/auth/steam/callback?${buildCallbackQuery(returnToState, steamId)}`,
      { headers: { cookie: forwardableCookieHeader(startHeaders) } },
    ))

    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toBe('http://localhost/ui/profile')
    const account = await context.internalAdapter.findAccountByKey({ providerId: 'steam', accountId: steamId })
    const user = await context.internalAdapter.findUserById(account!.userId)
    expect(user?.name).toBe(`Steam User ${steamId}`)
    expect(user?.image).toBeNull()

    const logged = steamLogError.mock.calls.flat().map(value => String(value)).join('\n')
    expect(logged).toContain('[steam-web-api]')
    expect(logged).not.toContain(STEAM_WEB_API_KEY)
    expect(logged).not.toContain('api.steampowered.com')
  })
})
