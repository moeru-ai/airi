import type { BetterAuthPlugin } from 'better-auth'

import type { AuthDatabase } from '../db'
import type { AuthEnv } from '../env'

import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

import { isUserBannedNow, session as sessionTable, user as userTable, verification as verificationTable } from '@proj-airi/auth-shared'
import { APIError } from 'better-auth'
import { createAuthEndpoint, getSessionFromCtx } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { eq } from 'drizzle-orm'
import { literal, maxLength, minLength, nonEmpty, optional, pipe, regex, safeParse, strictObject, string } from 'valibot'

import { buildAuthUiRedirectUrl } from '../auth-ui-url'
import { getTrustedOrigin } from '../origin'

const WEB_CALLBACK_PATH = '/api/auth/callback'
// NOTICE:
// Accept `/bff/auth/callback` during rollout while stage-web switches to `/api/auth/callback`.
// Cloudflare Workers and Railway deploy independently, so in-flight logins must still finish.
// Source: server/docs/ai/adr/2026-12-02-bff-session-exchange-handoff.md
// Removal condition: Remove `/bff/auth/callback` after stage-web production deploys `/api/auth/callback`.
const ALLOWED_CALLBACK_PATHS = new Set<string>([
  WEB_CALLBACK_PATH,
  '/bff/auth/callback',
])
const BFF_CODE_IDENTIFIER_PREFIX = 'bff-code:'
const BFF_CODE_TTL_MS = 60_000
const FORWARDED_PROVIDERS = new Set(['google', 'github', 'steam'])

const Base64UrlPattern = /^[\w-]+$/

const BffAuthorizeQuerySchema = strictObject({
  redirect_uri: pipe(string(), nonEmpty()),
  state: pipe(string(), minLength(8), maxLength(256)),
  code_challenge: pipe(string(), minLength(43), maxLength(128), regex(Base64UrlPattern)),
  code_challenge_method: literal('S256'),
  provider: optional(string()),
  prompt: optional(string()),
})

const BffExchangeBodySchema = strictObject({
  code: pipe(string(), minLength(16), maxLength(256), regex(Base64UrlPattern)),
  codeVerifier: pipe(string(), minLength(43), maxLength(128), regex(Base64UrlPattern)),
  redirectUri: pipe(string(), nonEmpty()),
})

const StoredBffCodeSchema = strictObject({
  sessionId: pipe(string(), nonEmpty()),
  userId: pipe(string(), nonEmpty()),
  redirectUri: pipe(string(), nonEmpty()),
  codeChallenge: pipe(string(), minLength(43), maxLength(128)),
})

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

function safeEqualStrings(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length)
    return false
  return timingSafeEqual(leftBuf, rightBuf)
}

function resolveTrustedBffRedirectUri(
  rawRedirectUri: string,
  env: Pick<AuthEnv, 'PUBLIC_URL' | 'ADDITIONAL_TRUSTED_ORIGINS'>,
): string | null {
  try {
    const parsed = new URL(rawRedirectUri)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return null
    if (!ALLOWED_CALLBACK_PATHS.has(parsed.pathname))
      return null
    if (parsed.search || parsed.hash || parsed.username || parsed.password)
      return null

    const publicOrigin = new URL(env.PUBLIC_URL).origin
    const isTrusted = parsed.origin === publicOrigin
      || Boolean(getTrustedOrigin(parsed.origin, env.ADDITIONAL_TRUSTED_ORIGINS))
    if (!isTrusted)
      return null

    return `${parsed.origin}${parsed.pathname}`
  }
  catch {
    return null
  }
}

/**
 * Establishes a first-party Better Auth session cookie on a trusted same-origin BFF host.
 *
 * `GET /api/auth/bff/authorize` validates the trusted BFF callback URI and PKCE challenge,
 * routes unauthenticated callers through the standalone Auth UI, and issues a single-use
 * 60-second code bound to the current Better Auth database session.
 * `POST /api/auth/bff/exchange` atomically consumes the code, checks PKCE S256, and writes
 * Better Auth's signed session cookie for the BFF proxy to forward to the browser.
 */
export function bffSessionExchange(db: AuthDatabase, env: AuthEnv): BetterAuthPlugin {
  return {
    id: 'bff-session-exchange',
    endpoints: {
      bffAuthorize: createAuthEndpoint('/bff/authorize', {
        method: 'GET',
      }, async (ctx) => {
        const requestUrl = ctx.request ? new URL(ctx.request.url) : null
        if (!requestUrl)
          throw new APIError('BAD_REQUEST', { code: 'INVALID_REQUEST', message: 'Missing request URL.' })

        const parsedQuery = safeParse(BffAuthorizeQuerySchema, {
          redirect_uri: requestUrl.searchParams.get('redirect_uri') ?? '',
          state: requestUrl.searchParams.get('state') ?? '',
          code_challenge: requestUrl.searchParams.get('code_challenge') ?? '',
          code_challenge_method: requestUrl.searchParams.get('code_challenge_method') ?? '',
          provider: requestUrl.searchParams.get('provider') ?? undefined,
          prompt: requestUrl.searchParams.get('prompt') ?? undefined,
        })
        if (!parsedQuery.success)
          throw new APIError('BAD_REQUEST', { code: 'INVALID_BFF_REQUEST', message: 'Invalid BFF authorization parameters.' })

        const trustedRedirectUri = resolveTrustedBffRedirectUri(parsedQuery.output.redirect_uri, env)
        if (!trustedRedirectUri)
          throw new APIError('BAD_REQUEST', { code: 'INVALID_REDIRECT_URI', message: 'Untrusted BFF redirect URI.' })

        const forceLogin = parsedQuery.output.prompt === 'login'
        const resolved = forceLogin ? null : await getSessionFromCtx(ctx)
        const [activeSession] = resolved
          ? await db.select().from(sessionTable).where(eq(sessionTable.id, resolved.session.id)).limit(1)
          : []
        const [activeUser] = resolved
          ? await db.select().from(userTable).where(eq(userTable.id, resolved.user.id)).limit(1)
          : []

        if (
          !resolved
          || !activeSession
          || !activeUser
          || activeSession.userId !== activeUser.id
          || activeSession.expiresAt.getTime() <= Date.now()
          || isUserBannedNow(activeUser)
        ) {
          const signInUrl = new URL('/auth/sign-in', env.PUBLIC_URL)
          signInUrl.searchParams.set('bff', '1')
          signInUrl.searchParams.set('redirect_uri', trustedRedirectUri)
          signInUrl.searchParams.set('state', parsedQuery.output.state)
          signInUrl.searchParams.set('code_challenge', parsedQuery.output.code_challenge)
          signInUrl.searchParams.set('code_challenge_method', 'S256')
          if (parsedQuery.output.provider && FORWARDED_PROVIDERS.has(parsedQuery.output.provider))
            signInUrl.searchParams.set('provider', parsedQuery.output.provider)

          throw ctx.redirect(buildAuthUiRedirectUrl(env.AUTH_UI_URL, signInUrl.toString(), env.PUBLIC_URL))
        }

        const code = randomBytes(32).toString('base64url')
        const now = new Date()
        await db.insert(verificationTable).values({
          id: randomUUID(),
          identifier: `${BFF_CODE_IDENTIFIER_PREFIX}${sha256Hex(code)}`,
          value: JSON.stringify({
            sessionId: activeSession.id,
            userId: resolved.user.id,
            redirectUri: trustedRedirectUri,
            codeChallenge: parsedQuery.output.code_challenge,
          }),
          expiresAt: new Date(now.getTime() + BFF_CODE_TTL_MS),
          createdAt: now,
          updatedAt: now,
        })

        const callbackUrl = new URL(trustedRedirectUri)
        callbackUrl.searchParams.set('code', code)
        callbackUrl.searchParams.set('state', parsedQuery.output.state)
        throw ctx.redirect(callbackUrl.toString())
      }),

      bffExchange: createAuthEndpoint('/bff/exchange', {
        method: 'POST',
        body: BffExchangeBodySchema,
      }, async (ctx) => {
        const trustedRedirectUri = resolveTrustedBffRedirectUri(ctx.body.redirectUri, env)
        if (!trustedRedirectUri)
          throw new APIError('BAD_REQUEST', { code: 'INVALID_REDIRECT_URI', message: 'Untrusted BFF redirect URI.' })

        const identifier = `${BFF_CODE_IDENTIFIER_PREFIX}${sha256Hex(ctx.body.code)}`
        const [consumed] = await db
          .delete(verificationTable)
          .where(eq(verificationTable.identifier, identifier))
          .returning()

        if (!consumed || consumed.expiresAt.getTime() <= Date.now())
          throw new APIError('BAD_REQUEST', { code: 'INVALID_BFF_CODE', message: 'Authorization code is invalid or expired.' })

        let rawPayload: unknown
        try {
          rawPayload = JSON.parse(consumed.value)
        }
        catch {
          throw new APIError('BAD_REQUEST', { code: 'INVALID_BFF_CODE', message: 'Authorization code payload is invalid.' })
        }

        const parsedPayload = safeParse(StoredBffCodeSchema, rawPayload)
        if (!parsedPayload.success)
          throw new APIError('BAD_REQUEST', { code: 'INVALID_BFF_CODE', message: 'Authorization code payload is invalid.' })

        if (parsedPayload.output.redirectUri !== trustedRedirectUri)
          throw new APIError('BAD_REQUEST', { code: 'REDIRECT_URI_MISMATCH', message: 'Redirect URI does not match.' })

        const expectedChallenge = sha256Base64Url(ctx.body.codeVerifier)
        if (!safeEqualStrings(expectedChallenge, parsedPayload.output.codeChallenge))
          throw new APIError('BAD_REQUEST', { code: 'INVALID_CODE_VERIFIER', message: 'PKCE verifier does not match.' })

        const [sessionRow] = await db
          .select()
          .from(sessionTable)
          .where(eq(sessionTable.id, parsedPayload.output.sessionId))
          .limit(1)
        const [userRow] = await db
          .select()
          .from(userTable)
          .where(eq(userTable.id, parsedPayload.output.userId))
          .limit(1)

        if (
          !sessionRow
          || !userRow
          || sessionRow.userId !== userRow.id
          || sessionRow.expiresAt.getTime() <= Date.now()
          || isUserBannedNow(userRow)
        ) {
          throw new APIError('UNAUTHORIZED', { code: 'SESSION_INVALID', message: 'Session is no longer active.' })
        }

        await setSessionCookie(ctx, { session: sessionRow, user: userRow })
        return ctx.json({ ok: true })
      }),
    },
  }
}
