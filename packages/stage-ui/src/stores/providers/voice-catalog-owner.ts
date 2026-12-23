import { is, jwsCompact, pipe, string } from 'valibot'

/** The authentication state that decides who owns a voice catalog. */
export interface VoiceCatalogLogin {
  isAuthenticated: boolean
  userId: string | undefined
  /** The session ID that the server returned. For a JWT, it identifies the token and not the login. */
  sessionId: string | undefined
  /** The auth store advances it on a sign-in, a sign-out, and an account change, but not on a token refresh. */
  sessionVersion: number
  /** Null when the login uses a cookie. */
  accessToken: string | null
}

const JwtSchema = pipe(string(), jwsCompact())

/**
 * Resolves the opaque key of the login that owns the voice catalogs of authentication-owned providers.
 *
 * A changed key ends the current voice requests, the cached catalogs, and the selected voice.
 * The key must therefore stay the same while a login only refreshes its access token.
 */
export function resolveVoiceCatalogOwner(login: VoiceCatalogLogin): string {
  // The Auth service returns the `jti` of a JWT as the session ID, so each refresh changes it.
  // The `sid` claim cannot replace it, because a refreshed token can omit `sid` and stay valid.
  // Source: server/docs/ai/adr/2026-09-20-oidc-jwt-session-boundary.md
  if (is(JwtSchema, login.accessToken))
    return JSON.stringify(['jwt', login.isAuthenticated, login.sessionVersion, login.userId])

  // Without a JWT, the session ID identifies the server session of the login.
  return JSON.stringify(['session', login.isAuthenticated, login.sessionId, login.userId])
}
