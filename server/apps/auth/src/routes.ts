import type { AuthSession } from '@proj-airi/auth-shared'
import type { InternalRequestVerifier } from '@proj-airi/backend-shared/internal-auth'
import type { AccountEventPublisher } from '@proj-airi/backend-shared/redis-stream'

import type { AuthInstance } from './auth'
import type { AuthDatabase } from './db'
import type { AuthEnv } from './env'
import type { RateLimitMetrics } from './otel'
import type { SocialAuthorizationRevoker } from './social-authorization'

import { createHash } from 'node:crypto'

import { account, isBotAccount, isUserBannedNow, toPublicAuthUser, user } from '@proj-airi/auth-shared'
import { createBadRequestError, createForbiddenError, createInternalError, createUnauthorizedError, ok } from '@proj-airi/backend-shared/http'
import { createInternalAuthMiddleware, INTERNAL_SCOPES } from '@proj-airi/backend-shared/internal-auth'
import { and, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { boolean, email, jwsCompact, nonEmpty, number, object, pipe, safeParse, string, transform } from 'valibot'

import { ensureDynamicFirstPartyRedirectUri } from './auth'
import {
  AUTH_UI_PUBLIC_URL_QUERY_PARAM,
  buildAuthUiRedirectUrl,
  buildAuthUiUrl,
  DEFAULT_AUTH_UI_URL,
  resolveAuthUiUrl,
  SERVER_AUTH_UI_BASE_PATH,
  SERVER_DEV_AUTH_UI_URL,
  SERVER_DEV_PUBLIC_URL,
} from './auth-ui-url'
import { createInternalAccountDeletionHandler } from './internal-account-deletion'
import { createOidcAccessTokenVerifier } from './oidc-access-token'
import { getTrustedOrigin } from './origin'
import { extractVerifiedSessionRateLimitKey, rateLimiter } from './rate-limit'

export {
  AUTH_UI_PUBLIC_URL_QUERY_PARAM,
  buildAuthUiRedirectUrl,
  buildAuthUiUrl,
  DEFAULT_AUTH_UI_URL,
  resolveAuthUiUrl,
  SERVER_AUTH_UI_BASE_PATH,
  SERVER_DEV_AUTH_UI_URL,
  SERVER_DEV_PUBLIC_URL,
}

export interface HonoEnv {
  Variables: {
    user: AuthSession['user'] | null
    session: AuthSession['session'] | null
  }
}

const FORWARDED_AUTH_UI_PROVIDERS = new Set(['google', 'github', 'steam'])
const JwtBearerTokenSchema = pipe(
  string(),
  transform(value => value.trim()),
  jwsCompact('Bearer token must be a compact JWT'),
)

/** Restores a trusted mobile provider hint after the OIDC plugin builds its sign-in redirect. */
function forwardAuthUiProviderHint(requestUrl: string, response: Response): Response {
  const request = new URL(requestUrl)
  const provider = request.searchParams.get('provider')
  const location = response.headers.get('location')

  if (response.status < 300 || response.status >= 400 || !provider || !FORWARDED_AUTH_UI_PROVIDERS.has(provider) || !location)
    return response

  const target = new URL(location, request)
  if (target.origin !== request.origin || target.pathname !== `${SERVER_AUTH_UI_BASE_PATH}/sign-in`)
    return response

  target.searchParams.set('provider', provider)

  const headers = new Headers(response.headers)
  headers.set('location', location.startsWith('/') ? `${target.pathname}${target.search}${target.hash}` : target.toString())
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function readBearerToken(headers: Headers): string | null {
  const authorization = headers.get('authorization')
  if (!authorization || authorization.slice(0, 7).toLowerCase() !== 'bearer ')
    return null

  const token = safeParse(JwtBearerTokenSchema, authorization.slice(7))
  return token.success ? token.output : null
}

type JwtAccessTokenResolution
  = | { status: 'ok', session: AuthSession }
    | { status: 'rejected' }
    | { status: 'none' }

async function resolveJwtAccessToken(
  db: AuthDatabase,
  verifyAccessToken: ReturnType<typeof createOidcAccessTokenVerifier>,
  loadJwks: Parameters<ReturnType<typeof createOidcAccessTokenVerifier>>[1],
  accessToken: string,
): Promise<JwtAccessTokenResolution> {
  const claims = await verifyAccessToken(accessToken, loadJwks)
  if (!claims)
    return { status: 'none' }

  const resolvedUser = await db.query.user.findFirst({
    where: eq(user.id, claims.sub),
  })
  if (!resolvedUser)
    return { status: 'none' }
  if (isBotAccount(resolvedUser))
    return { status: 'rejected' }

  const issuedAt = new Date(claims.iat * 1000)
  return {
    status: 'ok',
    session: {
      user: toPublicAuthUser(resolvedUser),
      session: {
        id: claims.jti ?? claims.sub,
        token: accessToken,
        userId: claims.sub,
        createdAt: issuedAt,
        updatedAt: issuedAt,
        expiresAt: new Date(claims.exp * 1000),
        ipAddress: null,
        userAgent: null,
      },
    },
  }
}

async function resolveSessionIgnoringBan(
  auth: AuthInstance,
  db: AuthDatabase,
  verifyAccessToken: ReturnType<typeof createOidcAccessTokenVerifier>,
  headers: Headers,
): Promise<AuthSession | null> {
  const accessToken = readBearerToken(headers)
  if (accessToken) {
    const jwtResult = await resolveJwtAccessToken(
      db,
      verifyAccessToken,
      () => auth.api.getJwks(),
      accessToken,
    )
    if (jwtResult.status === 'ok')
      return jwtResult.session
    if (jwtResult.status === 'rejected')
      return null
  }

  const session = await auth.api.getSession({ headers })
  if (session?.user && session?.session)
    return session

  return null
}

async function resolveAuthRequest(
  auth: AuthInstance,
  db: AuthDatabase,
  verifyAccessToken: ReturnType<typeof createOidcAccessTokenVerifier>,
  headers: Headers,
): Promise<AuthSession | null> {
  const resolved = await resolveSessionIgnoringBan(auth, db, verifyAccessToken, headers)
  if (!resolved || isUserBannedNow(resolved.user))
    return null

  return resolved
}

function buildGravatarUrl(emailAddress: string): string | null {
  const normalized = emailAddress.trim().toLowerCase()
  if (!normalized)
    return null

  const url = new URL(createHash('sha256').update(normalized).digest('hex'), 'https://www.gravatar.com/avatar/')
  // `d=404` makes Gravatar fail when the email has no Gravatar image.
  // The client `Avatar` then draws its generated beam fallback from the user ID.
  url.searchParams.set('d', '404')
  url.searchParams.set('s', '200')
  return url.toString()
}

const CheckEmailIdentifierBodySchema = object({
  email: pipe(
    string(),
    transform(value => value.trim().toLowerCase()),
    nonEmpty('email is required'),
    email('email must be a valid email address'),
  ),
})

const CheckEmailIdentifierResponseSchema = object({
  exists: boolean(),
  hasPassword: boolean(),
  emailVerified: boolean(),
})

/** Returns navigation hints from persisted account state without authenticating the caller. */
async function checkEmailIdentifier(db: AuthDatabase, body: unknown) {
  const parsed = safeParse(CheckEmailIdentifierBodySchema, body)
  if (!parsed.success)
    throw createBadRequestError('Invalid email', 'INVALID_EMAIL')

  const [matched] = await db
    .select({ id: user.id, emailVerified: user.emailVerified, accountType: user.accountType })
    .from(user)
    .where(eq(user.email, parsed.output.email))
    .limit(1)
  if (!matched || isBotAccount(matched))
    return { exists: false, hasPassword: false, emailVerified: false }

  const [credential] = await db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, matched.id), eq(account.providerId, 'credential')))
    .limit(1)
  return { exists: true, hasPassword: !!credential, emailVerified: matched.emailVerified }
}

function createAuthUiRoutes(env: AuthEnv) {
  return new Hono<HonoEnv>()
    .get(SERVER_AUTH_UI_BASE_PATH, c => c.redirect(buildAuthUiRedirectUrl(env.AUTH_UI_URL, c.req.url, env.PUBLIC_URL)))
    .get(`${SERVER_AUTH_UI_BASE_PATH}/*`, c => c.redirect(buildAuthUiRedirectUrl(env.AUTH_UI_URL, c.req.url, env.PUBLIC_URL)))
}

function createElectronCallbackRelay(env: AuthEnv) {
  return new Hono<HonoEnv>().get('/', (c) => {
    const request = new URL(c.req.url)
    return c.redirect(buildAuthUiUrl(env.AUTH_UI_URL, '/api/auth/oidc/electron-callback', request.search))
  })
}

const SESSION_JWT_TTL_SECONDS = 300

const InternalCookieSessionResponseSchema = object({
  userId: pipe(string(), nonEmpty()),
  sessionId: pipe(string(), nonEmpty()),
  createdAt: pipe(string(), nonEmpty()),
  updatedAt: pipe(string(), nonEmpty()),
  expiresAt: pipe(string(), nonEmpty()),
})

const SessionJwtResponseSchema = object({
  token: pipe(string(), nonEmpty()),
  expiresIn: number(),
  expiresAt: pipe(string(), nonEmpty()),
})

function copyCookieHeaderOnly(headers: Headers): Headers {
  const next = new Headers()
  const cookie = headers.get('cookie')
  if (cookie)
    next.set('cookie', cookie)
  return next
}

async function resolveCookieSessionOnly(
  auth: AuthInstance,
  headers: Headers,
  options?: { disableRefresh?: boolean },
): Promise<{ session: AuthSession, setCookies: string[] } | null> {
  if (!headers.get('cookie'))
    return null

  const result = await auth.api.getSession({
    headers: copyCookieHeaderOnly(headers),
    returnHeaders: true,
    ...(options?.disableRefresh ? { query: { disableRefresh: true } } : {}),
  })
  const session = result.response
  if (!session?.user || !session?.session || isUserBannedNow(session.user))
    return null

  return {
    session,
    setCookies: result.headers.getSetCookie(),
  }
}

function assertTrustedCookieRequestOrigin(
  headers: Headers,
  publicUrl: string,
  additionalTrustedOrigins: readonly string[],
): void {
  const fetchSite = headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite === 'cross-site')
    throw createForbiddenError('Cross-site session requests are not allowed')

  const trustedOrigins = [...additionalTrustedOrigins]
  try {
    trustedOrigins.push(new URL(publicUrl).origin)
  }
  catch {
    // Ignore malformed PUBLIC_URL and fall back to configured trusted origins.
  }

  const origin = headers.get('origin')?.trim()
  if (origin) {
    if (!getTrustedOrigin(origin, trustedOrigins))
      throw createForbiddenError('Untrusted request origin')
    return
  }

  const referer = headers.get('referer')?.trim()
  if (referer) {
    let refererOrigin = ''
    try {
      refererOrigin = new URL(referer).origin
    }
    catch {
      throw createForbiddenError('Untrusted request origin')
    }
    if (!getTrustedOrigin(refererOrigin, trustedOrigins))
      throw createForbiddenError('Untrusted request origin')
  }
}

function createInternalAuthRoutes(
  deps: AuthRoutesDeps,
  verifyAccessToken: ReturnType<typeof createOidcAccessTokenVerifier>,
) {
  const deleteAccountHandler = createInternalAccountDeletionHandler({
    auth: deps.auth,
    db: deps.db,
    env: deps.env,
    socialAuthorization: deps.socialAuthorization,
    accountEvents: deps.accountEvents,
    verifyAccessToken,
    resolveCookieSession: headers => resolveCookieSessionOnly(deps.auth, headers, { disableRefresh: true }),
    assertTrustedOrigin: headers => assertTrustedCookieRequestOrigin(headers, deps.env.PUBLIC_URL, deps.env.ADDITIONAL_TRUSTED_ORIGINS),
  })

  return new Hono<HonoEnv>()
    .use(
      '/session',
      createInternalAuthMiddleware({
        verifier: deps.internalAuthVerifier,
        requiredScope: INTERNAL_SCOPES.AUTH_SESSION_READ,
        // Read-only cookie lookup avoids a Redis write per request while still
        // enforcing Ed25519 signature, 30-second TTL, request binding, and scope.
        skipReplayCheck: true,
      }),
    )
    .get('/session', async (c) => {
      const disableRefresh = c.req.query('disableRefresh') === 'true'
      const resolved = await resolveCookieSessionOnly(deps.auth, c.req.raw.headers, { disableRefresh })
      if (!resolved)
        throw createUnauthorizedError('Active session cookie is required')

      const { session, setCookies } = resolved
      const parsed = safeParse(InternalCookieSessionResponseSchema, {
        userId: session.user.id,
        sessionId: session.session.id,
        createdAt: session.session.createdAt.toISOString(),
        updatedAt: session.session.updatedAt.toISOString(),
        expiresAt: session.session.expiresAt.toISOString(),
      })
      if (!parsed.success)
        throw createInternalError()

      for (const cookie of setCookies)
        c.header('Set-Cookie', cookie, { append: true })

      return ok(c, parsed.output)
    })
    .use(
      '/delete-account',
      createInternalAuthMiddleware({
        verifier: deps.internalAuthVerifier,
        requiredScope: INTERNAL_SCOPES.AUTH_ACCOUNT_DELETE,
      }),
    )
    .post('/delete-account', deleteAccountHandler)
}

function createOIDCTokenAuthRoute(
  deps: Pick<AuthRoutesDeps, 'auth' | 'db' | 'env'>,
  verifyAccessToken: ReturnType<typeof createOidcAccessTokenVerifier>,
) {
  return new Hono<HonoEnv>()
    .on(['GET', 'POST'], '/get-session', async (c) => {
      const session = await resolveAuthRequest(deps.auth, deps.db, verifyAccessToken, c.req.raw.headers)
      if (!session) {
        // eslint-disable-next-line no-restricted-syntax -- The Better Auth client protocol owns this body.
        return c.json(null)
      }
      const image = session.user.image || buildGravatarUrl(session.user.email)
      // eslint-disable-next-line no-restricted-syntax -- The Better Auth client protocol owns this body.
      return c.json({ ...session, user: { ...session.user, image } })
    })
    .get('/list-sessions', async (c) => {
      const session = await resolveAuthRequest(deps.auth, deps.db, verifyAccessToken, c.req.raw.headers)
      // eslint-disable-next-line no-restricted-syntax -- The Better Auth client protocol owns this body.
      return c.json(session ? [session.session] : [])
    })
    .post('/session-jwt', async (c) => {
      assertTrustedCookieRequestOrigin(c.req.raw.headers, deps.env.PUBLIC_URL, deps.env.ADDITIONAL_TRUSTED_ORIGINS)

      const resolved = await resolveCookieSessionOnly(deps.auth, c.req.raw.headers)
      if (!resolved)
        throw createUnauthorizedError('Active session cookie is required')

      const { session, setCookies } = resolved
      const nowSeconds = Math.floor(Date.now() / 1000)
      const expiresAtSeconds = nowSeconds + SESSION_JWT_TTL_SECONDS
      const signed = await deps.auth.api.signJWT({
        body: {
          payload: {
            sub: session.user.id,
            sid: session.session.id,
            iss: `${deps.env.PUBLIC_URL}/api/auth`,
            aud: deps.env.PUBLIC_URL,
            iat: nowSeconds,
            exp: expiresAtSeconds,
          },
        },
      })

      const parsed = safeParse(SessionJwtResponseSchema, {
        token: signed.token,
        expiresIn: SESSION_JWT_TTL_SECONDS,
        expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
      })
      if (!parsed.success)
        throw createInternalError()

      for (const cookie of setCookies)
        c.header('Set-Cookie', cookie, { append: true })

      return ok(c, parsed.output)
    })
}

export interface AuthRoutesDeps {
  auth: AuthInstance
  db: AuthDatabase
  env: AuthEnv
  internalAuthVerifier: InternalRequestVerifier
  socialAuthorization: SocialAuthorizationRevoker
  accountEvents: Pick<AccountEventPublisher, 'publish'>
  rateLimitMetrics?: RateLimitMetrics | null
}

/**
 * All auth-related routes: sign-in page, rate-limited better-auth
 * helper routes, electron callback relay, catch-all, and
 * well-known metadata endpoints.
 *
 * Mounted at the root level because routes span multiple prefixes
 * (`/auth/*`, `/api/auth/*`, `/.well-known/*`).
 */
const SESSION_SCOPED_AUTH_PATHS = new Set([
  '/api/auth/get-session',
  '/api/auth/list-sessions',
  '/api/auth/session-jwt',
  '/api/auth/sign-out',
])
const BFF_EXCHANGE_AUTH_PATH = '/api/auth/bff/exchange'

export async function createAuthRoutes(deps: AuthRoutesDeps) {
  const verifyAccessToken = createOidcAccessTokenVerifier(deps.env.PUBLIC_URL)
  const defaultAuthRateLimiter = rateLimiter({
    max: 20,
    windowSec: 60,
    // Proxy trust is a deployment boundary, not a property of the public
    // API URL. Custom domains and private gateways must opt in explicitly.
    trustedProxy: deps.env.RATE_LIMIT_TRUSTED_PROXY,
    metrics: deps.rateLimitMetrics,
    routeLabel: 'auth.api',
  })
  const bffExchangeRateLimiter = rateLimiter({
    max: 120,
    windowSec: 60,
    trustedProxy: deps.env.RATE_LIMIT_TRUSTED_PROXY,
    metrics: deps.rateLimitMetrics,
    routeLabel: 'auth.bff-exchange',
  })
  const sessionRateLimiter = rateLimiter({
    max: 120,
    windowSec: 60,
    keyGenerator: c => extractVerifiedSessionRateLimitKey(c.req.header('cookie'), deps.env.BETTER_AUTH_SECRET) ?? 'anonymous',
    keyType: 'user',
    metrics: deps.rateLimitMetrics,
    routeLabel: 'auth.session',
  })

  async function handleAuthRequest(request: Request): Promise<Response> {
    const response = await deps.auth.handler(request)

    if (!(response instanceof Response))
      throw new TypeError('Expected auth handler to return a Response')

    return forwardAuthUiProviderHint(request.url, response)
  }

  return new Hono<HonoEnv>()
    .route('/', createAuthUiRoutes(deps.env))
    // Private service-to-service endpoints called by Resource API with
    // request-bound Ed25519 JWTs. Public edges also reject `/internal/*`.
    .route('/internal/auth', createInternalAuthRoutes(deps, verifyAccessToken))
    /**
     * Auth routes are handled by the auth instance directly,
     * Powered by better-auth.
     * Rate limited by the Auth-owned runtime configuration.
     */
    .use('/api/auth/*', async (c, next) => {
      const normalizedPath = c.req.path.replace(/\/+$/, '') || '/'
      if (SESSION_SCOPED_AUTH_PATHS.has(normalizedPath)) {
        const verifiedSessionKey = extractVerifiedSessionRateLimitKey(
          c.req.header('cookie'),
          deps.env.BETTER_AUTH_SECRET,
        )
        if (verifiedSessionKey)
          return await sessionRateLimiter(c, next)
      }
      if (normalizedPath === BFF_EXCHANGE_AUTH_PATH)
        return await bffExchangeRateLimiter(c, next)
      return await defaultAuthRateLimiter(c, next)
    })
    .all('/api/auth/admin', c => c.notFound())
    .all('/api/auth/admin/*', c => c.notFound())
    .use('/api/auth/oauth2/authorize', async (c, next) => {
      await ensureDynamicFirstPartyRedirectUri(deps.db, c.req.raw, deps.env.ADDITIONAL_TRUSTED_ORIGINS)
      await next()
    })
    // NOTICE:
    // `/api/auth/*` bypasses sessionMiddleware (and thus the ban gate in
    // resolveRequestAuth), and oauthProvider's /oauth2/userinfo validates the
    // bearer JWT by signature only — so a banned user's still-valid access
    // token (<=1h TTL) could otherwise read its own profile claims after a ban.
    // This guard re-applies the ban check on that one endpoint. We resolve the
    // subject ignoring the ban, then 403 if banned, so an invalid/expired token
    // still falls through to better-auth's own 401 rather than being masked.
    // (/oauth2/introspect needs confidential client credentials, which no
    // first-party AIRI client has, so it has no reachable banned-caller path.)
    .use('/api/auth/oauth2/userinfo', async (c, next) => {
      const resolved = await resolveSessionIgnoringBan(deps.auth, deps.db, verifyAccessToken, c.req.raw.headers)
      if (resolved && isUserBannedNow(resolved.user))
        throw createForbiddenError('This account has been banned')
      await next()
    })
    .route('/api/auth', createOIDCTokenAuthRoute(deps, verifyAccessToken))
    /**
     * Electron OIDC callback relay: serves an HTML page that forwards the
     * authorization code to the Electron loopback server via JS fetch().
     * This avoids navigating the browser to http://127.0.0.1:{port}.
     */
    .route('/api/auth/oidc/electron-callback', createElectronCallbackRelay(deps.env))
    /**
     * OAuth 2.1 Authorization Server metadata must live at the root-level
     * well-known path with the issuer path inserted for non-root issuers.
     */
    .on('GET', '/.well-known/oauth-authorization-server/api/auth', async (c) => {
      // eslint-disable-next-line no-restricted-syntax -- RFC 8414 owns the metadata body.
      return c.json(await deps.auth.api.getOAuthServerConfig(), 200, {
        'Cache-Control': 'public, max-age=15, stale-while-revalidate=15, stale-if-error=86400',
      })
    })
    /**
     * OpenID Connect discovery metadata uses path appending for issuers with
     * paths, so `/api/auth` serves its own `/.well-known/openid-configuration`.
     */
    .on('GET', '/api/auth/.well-known/openid-configuration', async (c) => {
      // eslint-disable-next-line no-restricted-syntax -- OpenID Connect Discovery owns the metadata body.
      return c.json(await deps.auth.api.getOpenIdConfig(), 200, {
        'Cache-Control': 'public, max-age=15, stale-while-revalidate=15, stale-if-error=86400',
      })
    })
    /**
     * Email-first identifier check.
     *
     * Powers the unified sign-in/up UI: the user types an email, the UI calls
     * this to decide whether to render a password input (existing user with
     * a credential account) or the new-account form (or steer them to a
     * social provider when only social accounts exist).
     *
     * Returns:
     * - `emailVerified`: the stored verification flag, or false for an unknown email.
     * - `exists`: a `user` row matches the email (case-insensitive).
     * - `hasPassword`: that user has an account row with `providerId='credential'`,
     *   i.e. can sign in via email + password (vs. social-only).
     *
     * Account-enumeration tradeoff: this confirms whether an email is
     * registered, mirroring the standard set by Google/Linear/Notion. We
     * accept the disclosure since the existing rate limiter applies a fixed
     * per-IP request limit to `/api/auth/*` and throttles enumeration attempts.
     */
    // Reject malformed adapter output without exposing internal validation details.
    .on('POST', '/api/auth/check-email', async (c) => {
      const body: unknown = await c.req.json().catch(() => null)
      const result = safeParse(CheckEmailIdentifierResponseSchema, await checkEmailIdentifier(deps.db, body))
      if (!result.success)
        throw createInternalError()
      return ok(c, result.output)
    })
    .on(['POST', 'GET'], '/api/auth/*', async (c) => {
      return handleAuthRequest(c.req.raw)
    })
}
