const DEFAULT_UPSTREAM_API_URL = 'https://api.airi.build'
const DEFAULT_UPSTREAM_CLOUD_URL = 'https://cloud.airi.build'
const WEB_LOGIN_PATH = '/api/auth/login'
const WEB_CALLBACK_PATH = '/api/auth/callback'
// NOTICE:
// Keep `/bff/auth/*` handled during rollout so stale tabs and in-flight logins still finish.
// Cloudflare Workers and browser sessions upgrade asynchronously.
// Source: server/docs/ai/adr/2026-12-02-bff-session-exchange-handoff.md
// Removal condition: Remove once cached tabs no longer navigate to `/bff/auth/*`.
const LEGACY_LOGIN_PATH = '/bff/auth/login'
const LEGACY_CALLBACK_PATH = '/bff/auth/callback'
const LEGACY_PKCE_COOKIE_PATH = '/bff/auth'
const BFF_PKCE_COOKIE_NAME = 'airi_bff_pkce'
const BFF_PKCE_MAX_AGE_SEC = 600
const ALLOWED_PROVIDERS = new Set(['google', 'github', 'steam'])

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'host',
])

export type BffFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface WorkerAssetsBinding {
  fetch: (request: Request) => Promise<Response>
}

export interface BffWorkerEnv {
  ASSETS?: WorkerAssetsBinding
  UPSTREAM_API_URL?: string
  UPSTREAM_CLOUD_URL?: string
}

interface BffPkceCookiePayload {
  state: string
  codeVerifier: string
  returnTo: string
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes)
    binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function stringToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value))
}

function base64UrlToString(value: string): string | null {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++)
      bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  }
  catch {
    return null
  }
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return bytesToBase64Url(new Uint8Array(digest))
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left)
  const rightBytes = new TextEncoder().encode(right)
  if (leftBytes.length !== rightBytes.length)
    return false
  let diff = 0
  for (let i = 0; i < leftBytes.length; i++)
    diff |= leftBytes[i]! ^ rightBytes[i]!
  return diff === 0
}

/** Strips any `Domain=` attribute so upstream cookies bind host-only to the BFF origin. */
export function rewriteSetCookieForBff(setCookie: string): string {
  return setCookie
    .split(';')
    .filter(part => !part.trim().toLowerCase().startsWith('domain='))
    .join(';')
}

function getSetCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === 'function')
    return headers.getSetCookie()
  const raw = headers.get('set-cookie')
  return raw ? [raw] : []
}

function appendRewrittenSetCookies(target: Headers, source: Headers): void {
  for (const cookie of getSetCookies(source))
    target.append('set-cookie', rewriteSetCookieForBff(cookie))
}

function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>()
  if (!cookieHeader)
    return cookies
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0)
      continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name)
      cookies.set(name, value)
  }
  return cookies
}

function sanitizeReturnTo(raw: string | null, appOrigin: string): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\'))
    return '/'
  try {
    const resolved = new URL(raw, appOrigin)
    if (
      resolved.origin !== appOrigin
      || resolved.pathname.startsWith('/bff/')
      || resolved.pathname === '/api/auth'
      || resolved.pathname.startsWith('/api/auth/')
    ) {
      return '/'
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  }
  catch {
    return '/'
  }
}

function buildPkceCookie(
  value: string,
  isHttps: boolean,
  maxAgeSec: number,
  cookiePath: string = WEB_CALLBACK_PATH,
): string {
  const parts = [
    `${BFF_PKCE_COOKIE_NAME}=${value}`,
    `Path=${cookiePath}`,
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (isHttps)
    parts.push('Secure')
  return parts.join('; ')
}

function copyProxyRequestHeaders(source: Headers, options?: { stripCookie?: boolean, preserveUpgrade?: boolean }): Headers {
  const headers = new Headers()
  for (const [key, value] of source.entries()) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower))
      continue
    if (lower === 'upgrade' && !options?.preserveUpgrade)
      continue
    if (options?.stripCookie && lower === 'cookie')
      continue
    headers.append(key, value)
  }
  return headers
}

function buildProxyResponseHeaders(upstreamHeaders: Headers, extraSetCookies: readonly string[] = []): Headers {
  const headers = new Headers()
  for (const [key, value] of upstreamHeaders.entries()) {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'set-cookie')
      continue
    headers.append(key, value)
  }
  appendRewrittenSetCookies(headers, upstreamHeaders)
  for (const cookie of extraSetCookies)
    headers.append('set-cookie', rewriteSetCookieForBff(cookie))
  return headers
}

async function handleBffLogin(request: Request, upstreamApiUrl: string): Promise<Response> {
  const requestUrl = new URL(request.url)
  const isHttps = requestUrl.protocol === 'https:'
  const returnTo = sanitizeReturnTo(requestUrl.searchParams.get('returnTo'), requestUrl.origin)
  const state = randomBase64Url(16)
  const codeVerifier = randomBase64Url(32)
  const codeChallenge = await sha256Base64Url(codeVerifier)

  const pkcePayload: BffPkceCookiePayload = { state, codeVerifier, returnTo }
  const encodedPayload = stringToBase64Url(JSON.stringify(pkcePayload))

  const authorizeUrl = new URL('/api/auth/bff/authorize', upstreamApiUrl)
  authorizeUrl.searchParams.set('redirect_uri', `${requestUrl.origin}${WEB_CALLBACK_PATH}`)
  authorizeUrl.searchParams.set('state', state)
  authorizeUrl.searchParams.set('code_challenge', codeChallenge)
  authorizeUrl.searchParams.set('code_challenge_method', 'S256')

  const provider = requestUrl.searchParams.get('provider')
  if (provider && ALLOWED_PROVIDERS.has(provider))
    authorizeUrl.searchParams.set('provider', provider)

  const prompt = requestUrl.searchParams.get('prompt')
  if (prompt === 'login')
    authorizeUrl.searchParams.set('prompt', 'login')

  const headers = new Headers({
    'Location': authorizeUrl.toString(),
    'Cache-Control': 'no-store',
  })
  headers.append('Set-Cookie', buildPkceCookie(encodedPayload, isHttps, BFF_PKCE_MAX_AGE_SEC, WEB_CALLBACK_PATH))
  return new Response(null, { status: 302, headers })
}

function redirectWithClearedPkce(location: string, isHttps: boolean, cookiePath: string): Response {
  const headers = new Headers({
    'Location': location,
    'Cache-Control': 'no-store',
  })
  headers.append('Set-Cookie', buildPkceCookie('', isHttps, 0, cookiePath))
  return new Response(null, { status: 302, headers })
}

async function handleBffCallback(
  request: Request,
  upstreamApiUrl: string,
  fetchImpl: BffFetch,
  options: { callbackPath: string, cookiePath: string } = {
    callbackPath: WEB_CALLBACK_PATH,
    cookiePath: WEB_CALLBACK_PATH,
  },
): Promise<Response> {
  const requestUrl = new URL(request.url)
  const isHttps = requestUrl.protocol === 'https:'

  const errorParam = requestUrl.searchParams.get('error')
  if (errorParam)
    return redirectWithClearedPkce(`/?auth_error=${encodeURIComponent(errorParam)}`, isHttps, options.cookiePath)

  const code = requestUrl.searchParams.get('code')
  const state = requestUrl.searchParams.get('state')
  const rawPkce = parseCookieHeader(request.headers.get('cookie')).get(BFF_PKCE_COOKIE_NAME)
  if (!code || !state || !rawPkce)
    return redirectWithClearedPkce('/?auth_error=missing_state', isHttps, options.cookiePath)

  const decoded = base64UrlToString(rawPkce)
  let pkce: BffPkceCookiePayload | null = null
  if (decoded) {
    try {
      const parsed = JSON.parse(decoded) as Partial<BffPkceCookiePayload>
      if (
        typeof parsed.state === 'string'
        && typeof parsed.codeVerifier === 'string'
        && typeof parsed.returnTo === 'string'
      ) {
        pkce = {
          state: parsed.state,
          codeVerifier: parsed.codeVerifier,
          returnTo: sanitizeReturnTo(parsed.returnTo, requestUrl.origin),
        }
      }
    }
    catch {
      pkce = null
    }
  }

  if (!pkce || !constantTimeEqual(state, pkce.state))
    return redirectWithClearedPkce('/?auth_error=invalid_state', isHttps, options.cookiePath)

  const exchangeResponse = await fetchImpl(new URL('/api/auth/bff/exchange', upstreamApiUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': requestUrl.origin,
    },
    body: JSON.stringify({
      code,
      codeVerifier: pkce.codeVerifier,
      redirectUri: `${requestUrl.origin}${options.callbackPath}`,
    }),
    redirect: 'manual',
  })

  if (!exchangeResponse.ok)
    return redirectWithClearedPkce('/?auth_error=exchange_failed', isHttps, options.cookiePath)

  const headers = new Headers({
    'Location': pkce.returnTo,
    'Cache-Control': 'no-store',
  })
  headers.append('Set-Cookie', buildPkceCookie('', isHttps, 0, options.cookiePath))
  appendRewrittenSetCookies(headers, exchangeResponse.headers)
  return new Response(null, { status: 302, headers })
}

type ProxyRequestInit = RequestInit & { duplex?: 'half' }

function buildSafeUpstreamUrl(baseUrl: string, pathname: string, search: string): URL | null {
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\'))
    return null
  try {
    const base = new URL(baseUrl)
    const upstream = new URL(base.origin)
    upstream.pathname = pathname
    upstream.search = search
    if (upstream.origin !== base.origin || upstream.username || upstream.password)
      return null
    return upstream
  }
  catch {
    return null
  }
}

const BLOCKED_BROWSER_PROXY_PATHS = [
  '/api/auth/session-jwt',
  '/api/auth/bff/exchange',
] as const

const BETTER_AUTH_SESSION_COOKIE_PATTERN = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/

function hasBetterAuthSessionCookie(cookieHeader: string | null): boolean {
  return Boolean(cookieHeader && BETTER_AUTH_SESSION_COOKIE_PATTERN.test(cookieHeader))
}

function isBlockedBrowserProxyPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/'
  return BLOCKED_BROWSER_PROXY_PATHS.some(
    blocked => normalized === blocked || normalized.startsWith(`${blocked}/`),
  )
}

async function handleApiOrWsProxy(
  request: Request,
  upstreamApiUrl: string,
  fetchImpl: BffFetch,
): Promise<Response> {
  const requestUrl = new URL(request.url)
  const normalizedPath = requestUrl.pathname.replace(/\/+$/, '') || '/'
  if (isBlockedBrowserProxyPath(normalizedPath))
    return Response.json({ error: 'Endpoint is restricted to internal BFF requests' }, { status: 403 })

  // Short-circuit unauthenticated session probes at the edge so visitors without a
  // session cookie never hit the upstream auth server or consume its IP rate limit.
  if (
    request.method === 'GET'
    && normalizedPath === '/api/auth/get-session'
    && !hasBetterAuthSessionCookie(request.headers.get('cookie'))
    && !request.headers.get('authorization')
  ) {
    return Response.json(null, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    })
  }
  const upstreamUrl = buildSafeUpstreamUrl(upstreamApiUrl, requestUrl.pathname, requestUrl.search)
  if (!upstreamUrl)
    return Response.json({ error: 'Invalid upstream path' }, { status: 400 })
  const isWebSocket = request.headers.get('upgrade')?.toLowerCase() === 'websocket'

  const headers = copyProxyRequestHeaders(request.headers, { preserveUpgrade: isWebSocket })
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null

  const init: ProxyRequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
    ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
  }

  const upstreamResponse = await fetchImpl(upstreamUrl, init)

  // Cloudflare Workers returns status 101 with a `webSocket` property on transparent upgrades.
  if (isWebSocket && upstreamResponse.status === 101)
    return upstreamResponse

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: buildProxyResponseHeaders(upstreamResponse.headers),
  })
}

async function handleCloudProxy(
  request: Request,
  upstreamApiUrl: string,
  upstreamCloudUrl: string,
  fetchImpl: BffFetch,
): Promise<Response> {
  const requestUrl = new URL(request.url)
  const strippedPath = requestUrl.pathname.slice('/cloud'.length) || '/'
  const upstreamUrl = buildSafeUpstreamUrl(upstreamCloudUrl, strippedPath, requestUrl.search)
  if (!upstreamUrl)
    return Response.json({ error: 'Invalid Cloud upstream path' }, { status: 400 })

  const headers = copyProxyRequestHeaders(request.headers, { stripCookie: true })
  const cookieHeader = request.headers.get('cookie')
  const renewedSetCookies: string[] = []

  if (cookieHeader && hasBetterAuthSessionCookie(cookieHeader) && !headers.has('authorization')) {
    const jwtResponse = await fetchImpl(new URL('/api/auth/session-jwt', upstreamApiUrl), {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: requestUrl.origin,
      },
      redirect: 'manual',
    })

    renewedSetCookies.push(...getSetCookies(jwtResponse.headers))

    if (jwtResponse.status === 403 || jwtResponse.status === 429) {
      return new Response(jwtResponse.body, {
        status: jwtResponse.status,
        statusText: jwtResponse.statusText,
        headers: buildProxyResponseHeaders(jwtResponse.headers),
      })
    }

    // An expired or revoked session cookie falls through without Authorization so public
    // Cloud routes (for example feature flags) succeed while protected routes return 401.
    if (jwtResponse.status !== 401) {
      if (!jwtResponse.ok) {
        return Response.json(
          { error: 'Cloud authentication exchange failed' },
          { status: 502 },
        )
      }

      const payload = await jwtResponse.json().catch(() => null) as { token?: unknown } | null
      if (typeof payload?.token !== 'string' || payload.token.length === 0) {
        return Response.json(
          { error: 'Cloud authentication exchange returned an invalid token' },
          { status: 502 },
        )
      }

      headers.set('Authorization', `Bearer ${payload.token}`)
    }
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null
  const init: ProxyRequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
    ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
  }

  const upstreamResponse = await fetchImpl(upstreamUrl, init)

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: buildProxyResponseHeaders(upstreamResponse.headers, renewedSetCookies),
  })
}

/**
 * Stateless same-origin BFF request handler shared by the Cloudflare Worker
 * entrypoint and local Vite dev middleware.
 */
export async function handleBffRequest(
  request: Request,
  env: BffWorkerEnv,
  fetchImpl: BffFetch = globalThis.fetch,
): Promise<Response | null> {
  const requestUrl = new URL(request.url)
  const { pathname } = requestUrl
  const upstreamApiUrl = env.UPSTREAM_API_URL || DEFAULT_UPSTREAM_API_URL
  const upstreamCloudUrl = env.UPSTREAM_CLOUD_URL || DEFAULT_UPSTREAM_CLOUD_URL

  if (pathname === WEB_LOGIN_PATH && request.method === 'GET')
    return await handleBffLogin(request, upstreamApiUrl)

  if (pathname === WEB_CALLBACK_PATH && request.method === 'GET')
    return await handleBffCallback(request, upstreamApiUrl, fetchImpl)

  if (pathname === LEGACY_LOGIN_PATH && request.method === 'GET') {
    return new Response(null, {
      status: 302,
      headers: {
        'Location': `${WEB_LOGIN_PATH}${requestUrl.search}`,
        'Cache-Control': 'no-store',
      },
    })
  }

  if (pathname === LEGACY_CALLBACK_PATH && request.method === 'GET') {
    return await handleBffCallback(request, upstreamApiUrl, fetchImpl, {
      callbackPath: LEGACY_CALLBACK_PATH,
      cookiePath: LEGACY_PKCE_COOKIE_PATH,
    })
  }

  if (
    pathname === '/api'
    || pathname.startsWith('/api/')
    || pathname === '/ws'
    || pathname.startsWith('/ws/')
  ) {
    return await handleApiOrWsProxy(request, upstreamApiUrl, fetchImpl)
  }

  if (pathname === '/cloud' || pathname.startsWith('/cloud/'))
    return await handleCloudProxy(request, upstreamApiUrl, upstreamCloudUrl, fetchImpl)

  return null
}

export default {
  async fetch(request: Request, env: BffWorkerEnv): Promise<Response> {
    const handled = await handleBffRequest(request, env)
    if (handled)
      return handled

    if (env.ASSETS)
      return await env.ASSETS.fetch(request)

    return new Response('Not Found', { status: 404 })
  },
}
