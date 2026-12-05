import type { AuthSession } from '@proj-airi/auth-shared'
import type { AccountEventPublisher } from '@proj-airi/backend-shared/redis-stream'
import type { BetterAuthOptions } from 'better-auth'
import type { Context } from 'hono'

import type { AuthInstance } from './auth'
import type { AuthDatabase } from './db'
import type { AuthEnv } from './env'
import type { createOidcAccessTokenVerifier } from './oidc-access-token'
import type { SocialAuthorizationRevoker } from './social-authorization'

import { isBotAccount, isUserBannedNow, session as sessionTable, toPublicAuthUser, user as userTable } from '@proj-airi/auth-shared'
import { ApiError, createBadRequestError, createForbiddenError, createUnauthorizedError, ok } from '@proj-airi/backend-shared/http'
import { getCookies } from 'better-auth/cookies'
import { and, eq } from 'drizzle-orm'
import { setCookie } from 'hono/cookie'
import { jwsCompact, nonEmpty, pipe, safeParse, strictObject, string, transform, trim } from 'valibot'

const FRESH_SESSION_MAX_AGE_MS = 5 * 60 * 1000

const InternalDeleteAccountRequestSchema = strictObject({
  userId: pipe(string(), trim(), nonEmpty()),
})

const JwtBearerTokenSchema = pipe(
  string(),
  transform(value => value.trim()),
  jwsCompact('Bearer token must be a compact JWT'),
)

export interface AccountDeletionExecutionDeps {
  db: AuthDatabase
  socialAuthorization: SocialAuthorizationRevoker
  accountEvents: Pick<AccountEventPublisher, 'publish'>
}

export interface InternalAccountDeletionDeps extends AccountDeletionExecutionDeps {
  auth: AuthInstance
  env: AuthEnv
  verifyAccessToken: ReturnType<typeof createOidcAccessTokenVerifier>
  resolveCookieSession: (headers: Headers) => Promise<{ session: AuthSession, setCookies: string[] } | null>
  assertTrustedOrigin: (headers: Headers) => void
}

function normalizeSameSite(value: unknown): 'Strict' | 'Lax' | 'None' | undefined {
  if (typeof value !== 'string')
    return undefined
  switch (value.toLowerCase()) {
    case 'strict':
      return 'Strict'
    case 'lax':
      return 'Lax'
    case 'none':
      return 'None'
    default:
      return undefined
  }
}

/** Appends expired Better Auth session cookies so browsers drop local session state immediately. */
function expireAuthSessionCookies(c: Context, authOptions: BetterAuthOptions | undefined, publicUrl: string): void {
  const cookies = getCookies(authOptions ?? { baseURL: publicUrl })
  for (const cookie of [cookies.sessionToken, cookies.sessionData, cookies.dontRememberToken]) {
    setCookie(c, cookie.name, '', {
      path: cookie.attributes.path ?? '/',
      httpOnly: cookie.attributes.httpOnly ?? true,
      secure: cookie.attributes.secure ?? false,
      sameSite: normalizeSameSite(cookie.attributes.sameSite),
      domain: cookie.attributes.domain,
      maxAge: 0,
    })
  }
}

async function resolveAuthoritativeSession(
  deps: InternalAccountDeletionDeps,
  headers: Headers,
): Promise<AuthSession | null> {
  const authorization = headers.get('authorization')
  if (authorization !== null) {
    if (authorization.slice(0, 7).toLowerCase() !== 'bearer ')
      return null

    const parsedToken = safeParse(JwtBearerTokenSchema, authorization.slice(7))
    if (!parsedToken.success)
      return null

    const claims = await deps.verifyAccessToken(parsedToken.output, () => deps.auth.api.getJwks())
    if (!claims?.sid)
      return null

    const [persistedSession] = await deps.db
      .select()
      .from(sessionTable)
      .where(and(eq(sessionTable.id, claims.sid), eq(sessionTable.userId, claims.sub)))
      .limit(1)
    if (!persistedSession || persistedSession.expiresAt <= new Date())
      return null

    const [resolvedUser] = await deps.db
      .select()
      .from(userTable)
      .where(eq(userTable.id, claims.sub))
      .limit(1)
    if (!resolvedUser || isUserBannedNow(resolvedUser) || isBotAccount(resolvedUser))
      return null

    return { user: toPublicAuthUser(resolvedUser), session: persistedSession }
  }

  if (!headers.get('cookie'))
    return null

  deps.assertTrustedOrigin(headers)
  const resolved = await deps.resolveCookieSession(headers)
  return resolved ? resolved.session : null
}

/**
 * Runs Auth-owned permanent account deletion in idempotent order:
 * 1. Revoke external social OAuth authorizations.
 * 2. Publish `user.deleted` (`user-deletion:<userId>`) to Redis Streams.
 * 3. Delete active sessions and hard-delete the user row.
 */
export async function executeAccountDeletion(
  deps: AccountDeletionExecutionDeps,
  userId: string,
): Promise<void> {
  await deps.socialAuthorization.revokeForUser(userId)
  // Publish before deleting the user row. A publish failure aborts deletion so
  // the caller can retry safely; consumers deduplicate on `user-deletion:<userId>`.
  await deps.accountEvents.publish('user.deleted', {
    id: `user-deletion:${userId}`,
    payload: { userId },
  })
  await deps.db.delete(sessionTable).where(eq(sessionTable.userId, userId))
  await deps.db.delete(userTable).where(eq(userTable.id, userId))
}

/**
 * Handles `POST /internal/auth/delete-account` after S2S Ed25519 verification.
 * Re-validates the forwarded end-user session as authoritative and fresh (< 5 minutes)
 * before revoking external grants, publishing `user.deleted`, and deleting the user row.
 */
export function createInternalAccountDeletionHandler(deps: InternalAccountDeletionDeps) {
  return async (c: Context) => {
    const parsed = safeParse(InternalDeleteAccountRequestSchema, await c.req.json().catch(() => null))
    if (!parsed.success)
      throw createBadRequestError('Invalid account deletion request')

    const resolved = await resolveAuthoritativeSession(deps, c.req.raw.headers)
    if (!resolved)
      throw createUnauthorizedError('Active session is required')

    if (resolved.user.id !== parsed.output.userId)
      throw createForbiddenError('Forwarded session does not match target user')

    // A refreshed JWT must not extend the persisted sign-in timestamp.
    if (Date.now() - resolved.session.createdAt.getTime() >= FRESH_SESSION_MAX_AGE_MS) {
      throw new ApiError(403, 'SESSION_NOT_FRESH', 'Sign in again before deleting your account.')
    }

    await executeAccountDeletion(deps, parsed.output.userId)
    expireAuthSessionCookies(c, deps.auth.options, deps.env.PUBLIC_URL)
    return ok(c, { success: true, message: 'User deleted' })
  }
}
