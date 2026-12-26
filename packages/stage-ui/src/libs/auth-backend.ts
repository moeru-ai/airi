import type { Session, User } from 'better-auth'

export type AuthTransportMode = 'cookie' | 'token'

export type AuthOAuthProvider = 'google' | 'github' | 'steam'

export interface AuthSessionSnapshot {
  user: User | null
  session: Session | null
  /** Short-lived access token when the platform uses Bearer transport, or null in cookie mode. */
  token: string | null
  sessionVersion: number
  verifiedSessionVersion: number
  needsLogin: boolean
}

/**
 * Platform-owned authentication backend.
 *
 * Implementations own credential persistence, token refresh serialization,
 * and cross-window or cross-tab synchronization outside Pinia:
 * - Electron main process (`stage-tamagotchi`) owns OIDC tokens in `safeStorage`
 *   and broadcasts read-only snapshots over Eventa IPC.
 * - Web BFF (`stage-web`) uses same-origin `HttpOnly` cookies with zero tokens
 *   stored in browser JavaScript.
 */
export interface AuthSessionBackend {
  readonly mode: AuthTransportMode
  getSnapshot: () => AuthSessionSnapshot
  subscribe: (listener: (snapshot: AuthSessionSnapshot) => void) => () => void
  initialize: () => Promise<void>
  fetchSession: (accessToken?: string | null) => Promise<boolean>
  signIn?: (provider?: AuthOAuthProvider) => Promise<void>
  signOut: () => Promise<void>
  getAccessToken: (expectedVersion?: number) => Promise<string | null>
  refreshAccessToken: (expectedVersion?: number, failedToken?: string | null) => Promise<string | null>
  expireSession: (expectedVersion?: number) => Promise<void>
  clearAllAuthState: () => Promise<void>
  requestLogin: () => Promise<void>
  consumeLoginRequest: () => Promise<boolean>
  listSessions?: () => Promise<unknown>
}

let activeAuthSessionBackend: AuthSessionBackend | null = null

/** Registers the active runtime's authentication backend before Pinia mounts. */
export function registerAuthSessionBackend(backend: AuthSessionBackend | null): void {
  activeAuthSessionBackend = backend
}

/** Returns the registered platform authentication backend, or null for the local OIDC fallback. */
export function getAuthSessionBackend(): AuthSessionBackend | null {
  return activeAuthSessionBackend
}
