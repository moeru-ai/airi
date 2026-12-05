import type { AuthSession } from '@proj-airi/auth-shared'
import type { InternalRequestSigner } from '@proj-airi/backend-shared/internal-auth'

import type { Database } from './db'

import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

import { isBotAccount, isUserBannedNow, toPublicAuthUser } from '@proj-airi/auth-shared'
import { INTERNAL_SCOPES, INTERNAL_SERVICES } from '@proj-airi/backend-shared/internal-auth'
import { eq } from 'drizzle-orm'
import { createRemoteJWKSet, errors, jwtVerify } from 'jose'
import { nonEmpty, object, pipe, safeParse, string } from 'valibot'

import * as authSchema from '@proj-airi/auth-shared'

import { getTrustedOrigin } from '../utils/origin'

interface RequestAuthEnv {
  ADDITIONAL_TRUSTED_ORIGINS?: readonly string[]
  AUTH_SERVER_URL: string
  AUTH_SERVER_INTERNAL_URL?: string
  TEST_AUTH_TOKEN: string
  TEST_AUTH_USER_ID: string
  TEST_AUTH_USER_EMAIL: string
  TEST_AUTH_USER_NAME: string
}

export interface ResolveRequestAuthOptions {
  method?: string
  requireTrustedOriginForCookie?: boolean
  disableCookieRefresh?: boolean
  onSetCookie?: (setCookies: string[]) => void
  internalRequestSigner?: InternalRequestSigner
  fetchRequest?: typeof fetch
}

interface TokenIssuerEnv {
  AUTH_SERVER_URL: string
  AUTH_SERVER_INTERNAL_URL?: string
}

export type RequestAuthSession = AuthSession

const BETTER_AUTH_SESSION_COOKIE_PATTERN = /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/
const COOKIE_SESSION_LOOKUP_TIMEOUT_MS = 5000
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

const InternalCookieSessionSchema = object({
  userId: pipe(string(), nonEmpty()),
  sessionId: pipe(string(), nonEmpty()),
  createdAt: pipe(string(), nonEmpty()),
  updatedAt: pipe(string(), nonEmpty()),
  expiresAt: pipe(string(), nonEmpty()),
})

function readBearerToken(headers: Headers): string | null {
  const authorization = headers.get('authorization')
  if (!authorization?.startsWith('Bearer '))
    return null

  const token = authorization.slice(7).trim()
  return token.length > 0 ? token : null
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

function resolveTestAuthToken(env: RequestAuthEnv, accessToken: string): AuthSession | null {
  if (!env.TEST_AUTH_TOKEN || !timingSafeStringEqual(accessToken, env.TEST_AUTH_TOKEN))
    return null

  const now = new Date()
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000)
  return {
    user: {
      id: env.TEST_AUTH_USER_ID,
      email: env.TEST_AUTH_USER_EMAIL.toLowerCase(),
      name: env.TEST_AUTH_USER_NAME,
      emailVerified: true,
      image: null,
      banned: false,
      banReason: null,
      banExpires: null,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    } as AuthSession['user'],
    session: {
      id: `test-auth:${env.TEST_AUTH_USER_ID}`,
      token: accessToken,
      userId: env.TEST_AUTH_USER_ID,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      ipAddress: null,
      userAgent: null,
    } as AuthSession['session'],
  }
}

const cachedJWKS = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

function getJWKS(env: TokenIssuerEnv): ReturnType<typeof createRemoteJWKSet> {
  const jwksUrl = new URL('/api/auth/jwks', env.AUTH_SERVER_INTERNAL_URL ?? env.AUTH_SERVER_URL).toString()
  const cached = cachedJWKS.get(jwksUrl)
  if (cached)
    return cached

  const jwks = createRemoteJWKSet(new URL(jwksUrl))
  cachedJWKS.set(jwksUrl, jwks)
  return jwks
}

/**
 * Verify a JWT access token issued by the OIDC provider.
 * Uses local signature verification via JWKS — no database query for the token itself.
 * Still requires one findUserById call to build the full RequestAuthSession.
 */
async function resolveJWTAccessToken(
  db: Database,
  env: TokenIssuerEnv,
  accessToken: string,
): Promise<AuthSession | null> {
  const jwks = getJWKS(env)
  let payload: Awaited<ReturnType<typeof jwtVerify>>['payload']
  try {
    // NOTICE: better-auth's jwt() plugin sets issuer to the full baseURL
    // including the path prefix (e.g. "http://localhost:3000/api/auth"),
    // not just the server origin.
    const verified = await jwtVerify(accessToken, jwks, {
      issuer: `${env.AUTH_SERVER_URL}/api/auth`,
      audience: env.AUTH_SERVER_URL,
    })
    payload = verified.payload
  }
  catch (error) {
    // A fetch failure while resolving JWKS is temporary. Let WebSocket auth
    // return its retryable close code instead of treating a valid token as bad.
    if (error instanceof TypeError || error instanceof errors.JWKSTimeout)
      throw error
    return null
  }

  if (!payload.sub)
    return null

  // The resource server deliberately reads only its authorization projection.
  // It does not instantiate Better Auth or depend on its internal adapter.
  const user = await db.query.user.findFirst({
    where: eq(authSchema.user.id, payload.sub),
  })
  if (!user || isBotAccount(user))
    return null

  return {
    user: toPublicAuthUser(user),
    session: {
      id: payload.jti ?? payload.sub,
      token: accessToken,
      userId: payload.sub,
      createdAt: payload.iat ? new Date(payload.iat * 1000) : new Date(),
      updatedAt: payload.iat ? new Date(payload.iat * 1000) : new Date(),
      expiresAt: payload.exp ? new Date(payload.exp * 1000) : new Date(),
      ipAddress: null,
      userAgent: null,
    },
  }
}

function hasBetterAuthSessionCookie(headers: Headers): boolean {
  const cookie = headers.get('cookie')
  return Boolean(cookie && BETTER_AUTH_SESSION_COOKIE_PATTERN.test(cookie))
}

function isTrustedCookieRequest(
  headers: Headers,
  env: RequestAuthEnv,
  options?: ResolveRequestAuthOptions,
): boolean {
  const additionalTrustedOrigins = [...(env.ADDITIONAL_TRUSTED_ORIGINS ?? [])]
  try {
    additionalTrustedOrigins.push(new URL(env.AUTH_SERVER_URL).origin)
  }
  catch {
    // Ignore malformed AUTH_SERVER_URL and fall back to configured trusted origins.
  }
  const fetchSite = headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (fetchSite === 'cross-site')
    return false

  const origin = headers.get('origin')?.trim()
  if (options?.requireTrustedOriginForCookie)
    return Boolean(origin && getTrustedOrigin(origin, additionalTrustedOrigins))

  const method = options?.method?.toUpperCase()
  if (!method || SAFE_HTTP_METHODS.has(method))
    return true

  if (origin)
    return Boolean(getTrustedOrigin(origin, additionalTrustedOrigins))

  const referer = headers.get('referer')?.trim()
  if (referer) {
    try {
      return Boolean(getTrustedOrigin(new URL(referer).origin, additionalTrustedOrigins))
    }
    catch {
      return false
    }
  }

  return true
}

/**
 * Resolves a Better Auth session cookie through the Auth service's private
 * endpoint so Better Auth and its signing secret stay isolated in `server/apps/auth`.
 */
async function resolveCookieSession(
  db: Database,
  env: RequestAuthEnv,
  headers: Headers,
  options?: ResolveRequestAuthOptions,
): Promise<AuthSession | null> {
  const cookie = headers.get('cookie')
  if (!cookie || !isTrustedCookieRequest(headers, env, options))
    return null

  const internalRequestSigner = options?.internalRequestSigner
  if (!internalRequestSigner)
    throw new Error('Internal request signer is required for cookie session lookup')

  const authBaseUrl = env.AUTH_SERVER_INTERNAL_URL ?? env.AUTH_SERVER_URL
  const lookupUrl = new URL('/internal/auth/session', authBaseUrl)
  // Do not renew the database session unless the caller can forward refreshed Set-Cookie headers.
  if (options?.disableCookieRefresh || !options?.onSetCookie)
    lookupUrl.searchParams.set('disableRefresh', 'true')

  const signed = await internalRequestSigner.signRequest({
    method: 'GET',
    url: lookupUrl,
    audience: INTERNAL_SERVICES.AUTH,
    scope: INTERNAL_SCOPES.AUTH_SESSION_READ,
  })

  const fetchRequest = options?.fetchRequest ?? fetch
  const response = await fetchRequest(lookupUrl, {
    method: 'GET',
    headers: {
      ...signed.headers,
      cookie,
    },
    signal: AbortSignal.timeout(COOKIE_SESSION_LOOKUP_TIMEOUT_MS),
  })

  if (response.status === 401)
    return null

  if (!response.ok)
    throw new Error(`Internal cookie session lookup failed: ${response.status}`)

  const body: unknown = await response.json().catch(() => null)
  const parsed = safeParse(InternalCookieSessionSchema, body)
  if (!parsed.success)
    throw new Error('Internal cookie session lookup returned an invalid payload')

  const user = await db.query.user.findFirst({
    where: eq(authSchema.user.id, parsed.output.userId),
  })
  if (!user || isUserBannedNow(user) || isBotAccount(user))
    return null

  const setCookies = response.headers.getSetCookie()
  if (setCookies.length > 0 && options?.onSetCookie)
    options.onSetCookie(setCookies)

  return {
    user: toPublicAuthUser(user),
    session: {
      id: parsed.output.sessionId,
      token: '',
      userId: parsed.output.userId,
      createdAt: new Date(parsed.output.createdAt),
      updatedAt: new Date(parsed.output.updatedAt),
      expiresAt: new Date(parsed.output.expiresAt),
      ipAddress: null,
      userAgent: null,
    },
  }
}

export async function resolveRequestAuth(
  db: Database,
  env: RequestAuthEnv,
  headers: Headers,
  options?: ResolveRequestAuthOptions,
): Promise<AuthSession | null> {
  const accessToken = readBearerToken(headers)
  let resolved: AuthSession | null = null

  if (accessToken) {
    const testSession = resolveTestAuthToken(env, accessToken)
    resolved = testSession ?? await resolveJWTAccessToken(db, env, accessToken)
  }
  else if (hasBetterAuthSessionCookie(headers)) {
    resolved = await resolveCookieSession(db, env, headers, options)
  }

  if (!resolved)
    return null

  // Reject banned principals on every request. OIDC JWT access tokens are
  // stateless — verified by signature, not by a session row — so the admin
  // plugin's session.create.before hook (which only fires on login) cannot
  // invalidate a token mid-TTL. Re-checking `user.banned` here (free: the user
  // row is already loaded) is what makes a ban take effect immediately across
  // the HTTP, WebSocket, and OIDC token paths that funnel through this function.
  if (isUserBannedNow(resolved.user))
    return null

  return resolved
}
