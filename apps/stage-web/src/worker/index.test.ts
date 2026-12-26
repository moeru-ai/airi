import { describe, expect, it, vi } from 'vitest'

import { handleBffRequest, rewriteSetCookieForBff } from './index'

describe('stage-web BFF worker', () => {
  const env = {
    UPSTREAM_API_URL: 'https://api.airi.build',
    UPSTREAM_CLOUD_URL: 'https://cloud.airi.build',
  }

  it('strips Domain attributes from Set-Cookie headers while preserving other flags', () => {
    const rewritten = rewriteSetCookieForBff(
      '__Secure-better-auth.session_token=abc.sig; Domain=api.airi.build; Path=/; HttpOnly; Secure; SameSite=Lax',
    )
    expect(rewritten).toBe('__Secure-better-auth.session_token=abc.sig; Path=/; HttpOnly; Secure; SameSite=Lax')
  })

  it('starts web login at /api/auth/login with an HttpOnly PKCE cookie scoped to /api/auth/callback', async () => {
    const response = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/auth/login?returnTo=%2Fsettings%2Faccount&provider=google&prompt=login'),
      env,
    )
    expect(response).not.toBeNull()
    expect(response!.status).toBe(302)

    const location = new URL(response!.headers.get('location')!)
    expect(location.origin).toBe('https://api.airi.build')
    expect(location.pathname).toBe('/api/auth/bff/authorize')
    expect(location.searchParams.get('redirect_uri')).toBe('https://airi.moeru.ai/api/auth/callback')
    expect(location.searchParams.get('code_challenge_method')).toBe('S256')
    expect(location.searchParams.get('provider')).toBe('google')
    expect(location.searchParams.get('prompt')).toBe('login')

    const setCookies = response!.headers.getSetCookie()
    expect(setCookies[0]).toContain('airi_bff_pkce=')
    expect(setCookies[0]).toContain('Path=/api/auth/callback')
    expect(setCookies[0]).toContain('HttpOnly')
    expect(setCookies[0]).toContain('Secure')
  })

  it('completes /api/auth/callback, exchanges code with PKCE verifier, and forwards host-only Set-Cookie', async () => {
    const loginRes = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/auth/login?returnTo=%2Fchat'),
      env,
    )
    const loginLocation = new URL(loginRes!.headers.get('location')!)
    const state = loginLocation.searchParams.get('state')!
    const pkceCookie = loginRes!.headers.getSetCookie()[0]!.split(';')[0]!

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      expect(url.toString()).toBe('https://api.airi.build/api/auth/bff/exchange')
      expect(init?.method).toBe('POST')
      const body = JSON.parse(String(init?.body)) as { code: string, codeVerifier: string, redirectUri: string }
      expect(body.code).toBe('one-time-code')
      expect(body.redirectUri).toBe('https://airi.moeru.ai/api/auth/callback')
      expect(body.codeVerifier.length).toBeGreaterThan(30)

      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', '__Secure-better-auth.session_token=tok.sig; Domain=api.airi.build; Path=/; HttpOnly; Secure; SameSite=Lax')
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers })
    })

    const callbackRes = await handleBffRequest(
      new Request(`https://airi.moeru.ai/api/auth/callback?code=one-time-code&state=${state}`, {
        headers: { Cookie: pkceCookie },
      }),
      env,
      fetchMock,
    )
    expect(callbackRes!.status).toBe(302)
    expect(callbackRes!.headers.get('location')).toBe('/chat')
    const cookies = callbackRes!.headers.getSetCookie()
    expect(cookies.some(c => c.startsWith('airi_bff_pkce=;') && c.includes('Path=/api/auth/callback'))).toBe(true)
    expect(cookies.some(c => c.startsWith('__Secure-better-auth.session_token=tok.sig;') && !c.includes('Domain='))).toBe(true)
  })

  it('redirects transitional /bff/auth/login to /api/auth/login and completes in-flight /bff/auth/callback', async () => {
    const legacyLoginRes = await handleBffRequest(
      new Request('https://airi.moeru.ai/bff/auth/login?returnTo=%2Fsettings&provider=github'),
      env,
    )
    expect(legacyLoginRes!.status).toBe(302)
    expect(legacyLoginRes!.headers.get('location')).toBe('/api/auth/login?returnTo=%2Fsettings&provider=github')

    const loginRes = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/auth/login?returnTo=%2Fsettings'),
      env,
    )
    const state = new URL(loginRes!.headers.get('location')!).searchParams.get('state')!
    const pkceCookie = loginRes!.headers.getSetCookie()[0]!.split(';')[0]!

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { redirectUri: string }
      expect(body.redirectUri).toBe('https://airi.moeru.ai/bff/auth/callback')
      return Response.json({ ok: true })
    })

    const legacyCallbackRes = await handleBffRequest(
      new Request(`https://airi.moeru.ai/bff/auth/callback?code=in-flight-code&state=${state}`, {
        headers: { Cookie: pkceCookie },
      }),
      env,
      fetchMock,
    )
    expect(legacyCallbackRes!.status).toBe(302)
    expect(legacyCallbackRes!.headers.get('location')).toBe('/settings')
    expect(legacyCallbackRes!.headers.getSetCookie().some(c => c.startsWith('airi_bff_pkce=;') && c.includes('Path=/bff/auth'))).toBe(true)
  })

  it('proxies /api/* with Cookie and rewrites upstream Set-Cookie headers', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      expect(url.toString()).toBe('https://api.airi.build/api/v1/flux?limit=10')
      expect(new Headers(init?.headers).get('cookie')).toBe('__Secure-better-auth.session_token=tok.sig')
      const headers = new Headers({ 'Content-Type': 'application/json' })
      headers.append('Set-Cookie', '__Secure-better-auth.session_token=renewed.sig; Domain=api.airi.build; Path=/; HttpOnly; Secure')
      return new Response(JSON.stringify({ balance: 42 }), { status: 200, headers })
    })

    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/v1/flux?limit=10', {
        headers: { Cookie: '__Secure-better-auth.session_token=tok.sig' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(200)
    expect(await res!.json()).toEqual({ balance: 42 })
    expect(res!.headers.getSetCookie()[0]).not.toContain('Domain=')
  })

  it('exchanges Cookie for a short-lived JWT before proxying /cloud/* and strips Cookie from cloud request', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.toString() === 'https://api.airi.build/api/auth/session-jwt') {
        expect(init?.method).toBe('POST')
        expect(new Headers(init?.headers).get('origin')).toBe('https://airi.moeru.ai')
        expect(new Headers(init?.headers).get('cookie')).toBe('__Secure-better-auth.session_token=tok.sig')
        const headers = new Headers({ 'Content-Type': 'application/json' })
        headers.append('Set-Cookie', '__Secure-better-auth.session_token=slid.sig; Domain=api.airi.build; Path=/; HttpOnly; Secure')
        return new Response(JSON.stringify({ token: 'short.jwt.token', expiresIn: 300 }), { status: 200, headers })
      }

      expect(url.toString()).toBe('https://cloud.airi.build/v1/inbox/unread')
      const reqHeaders = new Headers(init?.headers)
      expect(reqHeaders.get('authorization')).toBe('Bearer short.jwt.token')
      expect(reqHeaders.get('cookie')).toBeNull()
      return Response.json({ unread: 3 })
    })

    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/cloud/v1/inbox/unread', {
        headers: { Cookie: '__Secure-better-auth.session_token=tok.sig' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(200)
    expect(await res!.json()).toEqual({ unread: 3 })
    expect(res!.headers.getSetCookie().some(c => c.startsWith('__Secure-better-auth.session_token=slid.sig'))).toBe(true)
  })

  it('returns null for static SPA routes so ASSETS binding handles them', async () => {
    const res = await handleBffRequest(new Request('https://airi.moeru.ai/settings/account'), env)
    expect(res).toBeNull()
  })

  it('rejects protocol-relative Cloud paths before exchanging cookies or forwarding credentials', async () => {
    const fetchMock = vi.fn(async () => new Response('should not run', { status: 200 }))
    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/cloud//attacker.example/collect', {
        headers: { Cookie: '__Secure-better-auth.session_token=tok.sig' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sets duplex: half when forwarding streamed request bodies through Node fetch', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit & { duplex?: string }) => {
      expect(init?.duplex).toBe('half')
      return Response.json({ ok: true })
    })
    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/v1/echo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hello: 'world' }),
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects backslash open-redirect returnTo values and falls back to root', async () => {
    const loginRes = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/auth/login?returnTo=%2F%5Cattacker.example%2Fcollect'),
      env,
    )
    const state = new URL(loginRes!.headers.get('location')!).searchParams.get('state')!
    const pkceCookie = loginRes!.headers.getSetCookie()[0]!.split(';')[0]!

    const fetchMock = vi.fn(async () => Response.json({ ok: true }))
    const callbackRes = await handleBffRequest(
      new Request(`https://airi.moeru.ai/api/auth/callback?code=one-time-code&state=${state}`, {
        headers: { Cookie: pkceCookie },
      }),
      env,
      fetchMock,
    )
    expect(callbackRes!.status).toBe(302)
    expect(callbackRes!.headers.get('location')).toBe('/')
  })

  it('blocks direct browser access to credential-minting BFF endpoints', async () => {
    const fetchMock = vi.fn(async () => Response.json({ token: 'should-not-leak' }))
    for (const path of ['/api/auth/session-jwt', '/api/auth/session-jwt/', '/api/auth/bff/exchange']) {
      const res = await handleBffRequest(
        new Request(`https://airi.moeru.ai${path}`, {
          method: 'POST',
          headers: { Cookie: '__Secure-better-auth.session_token=tok.sig' },
        }),
        env,
        fetchMock,
      )
      expect(res!.status).toBe(403)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('skips session-jwt exchange on /cloud/* when only non-auth cookies are present', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      expect(url.toString()).toBe('https://cloud.airi.build/v1/feature-flags')
      const reqHeaders = new Headers(init?.headers)
      expect(reqHeaders.get('authorization')).toBeNull()
      expect(reqHeaders.get('cookie')).toBeNull()
      return Response.json({ flags: {} })
    })

    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/cloud/v1/feature-flags', {
        headers: { Cookie: 'ph_phc_test_posthog=1; theme=dark' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(200)
    expect(await res!.json()).toEqual({ flags: {} })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to an unauthenticated Cloud request when session-jwt rejects an expired session cookie with 401', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.toString() === 'https://api.airi.build/api/auth/session-jwt')
        return Response.json({ error: 'UNAUTHORIZED' }, { status: 401 })

      expect(url.toString()).toBe('https://cloud.airi.build/v1/feature-flags')
      expect(new Headers(init?.headers).get('authorization')).toBeNull()
      return Response.json({ flags: { public: true } })
    })

    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/cloud/v1/feature-flags', {
        headers: { Cookie: '__Secure-better-auth.session_token=expired.sig' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(200)
    expect(await res!.json()).toEqual({ flags: { public: true } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('still returns 403 when session-jwt rejects a forbidden session on /cloud/*', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).toString()).toBe('https://api.airi.build/api/auth/session-jwt')
      return Response.json({ error: 'FORBIDDEN' }, { status: 403 })
    })

    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/cloud/v1/feature-flags', {
        headers: { Cookie: '__Secure-better-auth.session_token=banned.sig' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(403)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('short-circuits unauthenticated GET /api/auth/get-session at the edge without hitting upstream', async () => {
    const fetchMock = vi.fn(async () => new Response('should not run', { status: 500 }))
    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/api/auth/get-session', {
        headers: { Cookie: 'ph_phc_test_posthog=1' },
      }),
      env,
      fetchMock,
    )
    expect(res!.status).toBe(200)
    expect(res!.headers.get('cache-control')).toBe('no-store')
    expect(await res!.json()).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns null for /auth/* SPA routes so cached legacy OIDC callbacks reach the frontend app', async () => {
    const fetchMock = vi.fn(async () => new Response('should not proxy', { status: 302 }))
    const res = await handleBffRequest(
      new Request('https://airi.moeru.ai/auth/callback?code=abc&state=xyz'),
      env,
      fetchMock,
    )
    expect(res).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
