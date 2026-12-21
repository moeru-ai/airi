import type { Session, User } from 'better-auth'
import type {} from 'pinia-plugin-synced'

import type { AuthSessionSnapshot } from '../libs/auth-backend'
import type { TokenResponse } from '../libs/auth-oidc'

import { errorMessageFrom } from '@moeru/std'
import { isStageTamagotchi } from '@proj-airi/stage-shared'
import { useTimeoutFn, whenever } from '@vueuse/core'
import { addMilliseconds, addSeconds, differenceInMilliseconds, isAfter, isBefore, subMilliseconds } from 'date-fns'
import { delay } from 'es-toolkit'
import { defineStore, getActivePinia } from 'pinia'
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue'

import { client } from '../composables/api'
import { useBreakpoints } from '../composables/use-breakpoints'
import { triggerSignIn } from '../libs/auth'
import { getAuthSessionBackend } from '../libs/auth-backend'
import { authClient, requestAuthSession } from '../libs/auth-client'
import { refreshAccessToken, revokeRefreshToken, TokenRefreshError } from '../libs/auth-oidc'
import { SERVER_URL } from '../libs/server'

/**
 * Delays between attempts after a refresh or a session request fails for a reason that
 * can pass, such as a network error, a 5xx, or a 429. Each failure doubles the delay up to the cap.
 * The refresh retry and the session retry count their failures separately.
 */
const retryBackoff = {
  initialMs: 30_000,
  maxMs: 5 * 60_000,
}

function retryDelayMs(failedAttempts: number): number {
  return Math.min(retryBackoff.initialMs * 2 ** failedAttempts, retryBackoff.maxMs)
}

/** Upper bound for each server step of sign-out. Local state clears regardless of the outcome. */
const SIGN_OUT_REQUEST_TIMEOUT_MS = 5_000

/** Web Lock name shared across same-origin tabs and windows during refresh token rotation. */
const CROSS_TAB_REFRESH_LOCK = 'airi:auth:token-refresh'

/** Minimum remaining lifetime required before adopting a token rotated by another tab. */
const ADOPTED_TOKEN_MIN_FRESHNESS_MS = 5_000

/** Lead time before token expiry when returning from a hidden or suspended tab triggers refresh. */
const VISIBILITY_REFRESH_LEAD_MS = 60_000

async function withCrossTabRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks?.request)
    return await task()
  return await locks.request(CROSS_TAB_REFRESH_LOCK, task)
}

/**
 * Answer of one session request.
 * - `authenticated`: the server confirmed the token, and identity is committed.
 * - `unauthenticated`: the server rejected the token. The credentials no longer prove identity.
 * - `unavailable`: the server did not answer, or the answer is stale. Local state stays as it was.
 */
type SessionLookup = 'authenticated' | 'unauthenticated' | 'unavailable'

function createLocalStorageForAuth() {
  const keys = {
    accessToken: 'auth/v1/token',
    refreshToken: 'auth/v1/refresh-token',
    idToken: 'auth/v1/oidc-id-token',
    oidcClientId: 'auth/v1/oidc-client-id',
    tokenExpiry: 'auth/v1/oidc-token-expiry',
  } as const

  function setOptional(key: string, value: string | null): void {
    if (value === null) {
      localStorage.removeItem(key)
      return
    }

    localStorage.setItem(key, value)
  }

  return {
    clear() {
      for (const key of Object.values(keys))
        localStorage.removeItem(key)
    },
    getAccessToken: () => localStorage.getItem(keys.accessToken),
    getRefreshToken: () => localStorage.getItem(keys.refreshToken),
    getIdToken: () => localStorage.getItem(keys.idToken),
    getOidcClientId: () => localStorage.getItem(keys.oidcClientId),
    getTokenExpiry() {
      const expiry = Number.parseInt(localStorage.getItem(keys.tokenExpiry) ?? '', 10)
      return Number.isFinite(expiry) ? expiry : null
    },
    setAccessToken: (value: string | null) => setOptional(keys.accessToken, value),
    setRefreshToken: (value: string | null) => setOptional(keys.refreshToken, value),
    setIdToken: (value: string | null) => setOptional(keys.idToken, value),
    setOidcClientId: (value: string | null) => setOptional(keys.oidcClientId, value),
    setTokenExpiry: (value: number | null) => setOptional(keys.tokenExpiry, value?.toString() ?? null),
  }
}

/** Tokens that complete one OIDC sign-in flow. */
export interface AuthTokenSet {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresIn: number
  clientId: string
}

/**
 * Auth store — holds identity state, Flux credits, and the capacitor remaining percent.
 *
 * This store has no dependency on `stores/providers`, which allows
 * `providers` to safely depend on it without creating a circular import.
 */
export const useAuthStore = defineStore('auth', () => {
  // A watcher or an await runs outside the setup of this store. The active
  // Pinia can then be another one, so keep the Pinia that owns this store.
  const pinia = getActivePinia()
  const backend = getAuthSessionBackend()
  const storage = createLocalStorageForAuth()

  // Pinia owns live auth state. Persistence is command-driven so a state patch
  // received from another window cannot write back into the transport.
  const user = ref<User | null>(null)
  const session = ref<Session | null>(null)
  const token = ref<string | null>(null)
  const refreshToken = ref<string | null>(null)
  // NOTICE:
  // Persisted to drive `id_token_hint` on RP-Initiated Logout
  // (`/api/auth/oauth2/end-session`). The `sid` claim inside the ID token is
  // what lets the OIDC provider locate the server-side session row to delete
  // — without this we'd be back to relying on cross-site session cookies.
  const idToken = ref<string | null>(null)
  const isAuthenticated = computed(() => !!user.value && !!session.value)
  const userId = computed(() => user.value?.id ?? 'local')
  const authMode = computed(() => backend?.mode ?? 'token')
  const hasCredentials = computed(() => authMode.value === 'cookie' ? isAuthenticated.value : Boolean(token.value))

  // --- OIDC token refresh state ---
  const oidcClientId = ref<string | null>(null)
  const tokenExpiry = ref<number | null>(null)
  const initialized = ref(false)
  /**
   * True after the startup restore of the session has an answer or a failure.
   * Until then, a null `user` does not mean a signed-out user. Analytics waits for it.
   */
  const sessionRestored = ref(false)
  /** The one startup restore. Every caller of `initialize` waits for the same run. */
  let restoring: Promise<void> | undefined
  // This runtime version follows user intent across windows. New sign-in, logout,
  // and explicit clearing advance it. Requests from older versions cannot commit.
  const sessionVersion = ref(0)
  // The session version that `user` belongs to. A new sign-in replaces the token first, and `user`
  // follows after the session request. Until they match, `user` does not describe the token.
  const verifiedSessionVersion = ref(0)
  /** False while the token can belong to another account than `user`. Requests that move private data must wait. */
  const isSessionVerified = computed(() => verifiedSessionVersion.value === sessionVersion.value)
  const verifiedSession = computed(() => isAuthenticated.value && isSessionVerified.value
    ? { userId: userId.value, sessionVersion: sessionVersion.value } as const
    : null)

  const credits = ref(0)
  /** Whole percent of the capacitor Flux left. Null without an active capacitor. */
  const capacitorPercent = ref<number | null>(null)
  /** Next recharge inside the billing period. Null when the Capacitor recharges only on renewal. */
  const capacitorRechargesAt = ref<string | null>(null)
  const fallbackToFlux = ref(false)

  // The leader owns this cross-window login request. Web consumes it locally;
  // Electron renderers compete to consume it before starting the IPC flow.
  const needsLogin = ref(false)
  const { isMobile } = useBreakpoints()

  function applyBackendSnapshot(snapshot: AuthSessionSnapshot): void {
    user.value = snapshot.user
    session.value = snapshot.session
    token.value = snapshot.token
    sessionVersion.value = snapshot.sessionVersion
    verifiedSessionVersion.value = snapshot.verifiedSessionVersion
    needsLogin.value = snapshot.needsLogin
  }

  if (backend) {
    applyBackendSnapshot(backend.getSnapshot())
    const unsubscribe = backend.subscribe(applyBackendSnapshot)
    onScopeDispose(unsubscribe)
  }

  whenever(needsLogin, async () => {
    if (isStageTamagotchi())
      return

    // Consume the request before opening an external browser or redirecting to BFF login.
    if (backend)
      await backend.consumeLoginRequest()
    needsLogin.value = false
    await triggerSignIn()
  })

  // Reset the flag if the viewport class flips, so a stale needsLogin from a
  // previous breakpoint does not surface again on resize.
  watch(isMobile, () => needsLogin.value = false)

  // --- Lifecycle hooks ---
  type AuthHook = () => void | Promise<void>
  const authenticatedHooks: AuthHook[] = []
  const logoutHooks: AuthHook[] = []

  function onAuthenticated(hook: AuthHook) {
    authenticatedHooks.push(hook)
    // If already authenticated when hook is registered, fire immediately.
    // This covers the case where auth resolves before the hook is registered.
    if (isAuthenticated.value) {
      hook()
    }
    return () => {
      const idx = authenticatedHooks.indexOf(hook)
      if (idx >= 0)
        authenticatedHooks.splice(idx, 1)
    }
  }

  function onLogout(hook: AuthHook) {
    logoutHooks.push(hook)
    return () => {
      const idx = logoutHooks.indexOf(hook)
      if (idx >= 0)
        logoutHooks.splice(idx, 1)
    }
  }

  // --- OIDC token refresh scheduling ---
  // Uses useTimeoutFn for automatic cleanup on store teardown.
  // The delay ref is updated by scheduleTokenRefresh before calling start().

  const refreshDelayMs = ref(0)
  // Single-flight refresh: multiple concurrent callers (timer + 401 retry + restore)
  // must not trigger multiple token exchanges. All share one in-flight promise.
  let inflightRefresh: Promise<string | null> | null = null

  // Failed attempts since the last successful refresh. It is runtime retry
  // state of the leader, so it stays outside the synced state.
  let refreshRetryAttempt = 0

  /**
   * Refreshes credentials only for the requested session version.
   * Stale or rejected requests return null and never return another account's token.
   *
   * A rejected refresh token clears the credentials and requests sign-in. Any other
   * failure keeps the credentials and schedules a retry with the refresh timer.
   * @param expectedVersion Session version captured by the caller. Defaults to the current version.
   */
  async function getAccessToken(expectedVersion = sessionVersion.value): Promise<string | null> {
    if (backend)
      return await backend.getAccessToken(expectedVersion)
    if (expectedVersion !== sessionVersion.value)
      return null
    return token.value
  }

  async function refreshTokenNow(expectedVersion = sessionVersion.value, failedToken?: string | null): Promise<string | null> {
    if (backend)
      return await backend.refreshAccessToken(expectedVersion, failedToken)
    if (expectedVersion !== sessionVersion.value)
      return null
    if (inflightRefresh)
      return inflightRefresh

    if (!refreshToken.value || !oidcClientId.value)
      return null

    const version = expectedVersion
    let requestToken = token.value
    const requestRefreshToken = refreshToken.value
    const requestClientId = oidcClientId.value
    const refresh = (async () => {
      interface AdoptedCredentials {
        accessToken: string
        refreshToken: string
        clientId: string | null
        idToken: string | null
        expiry: number | null
      }

      type LockOutcome
        = | { kind: 'stale' }
          | { kind: 'failed' }
          | { kind: 'adopted', credentials: AdoptedCredentials }
          | { kind: 'rotated', accessToken: string }

      const outcome = await withCrossTabRefreshLock<LockOutcome>(async () => {
        if (version !== sessionVersion.value || requestToken !== token.value)
          return { kind: 'stale' }

        // Re-read persisted tokens under the cross-tab lock so a tab waking after
        // sleep or leader failover adopts tokens rotated by another tab instead of
        // replaying an older refresh token outside the server reuse window.
        const persistedAccessToken = storage.getAccessToken()
        const persistedRefreshToken = storage.getRefreshToken()
        const persistedClientId = storage.getOidcClientId()
        const persistedExpiry = storage.getTokenExpiry()
        const persistedIdToken = storage.getIdToken()

        const rotatedByAnotherTab = Boolean(
          persistedAccessToken
          && persistedRefreshToken
          && (persistedRefreshToken !== requestRefreshToken || persistedAccessToken !== requestToken)
          && (persistedExpiry === null || isAfter(persistedExpiry, addMilliseconds(new Date(), ADOPTED_TOKEN_MIN_FRESHNESS_MS))),
        )

        if (rotatedByAnotherTab && persistedAccessToken && persistedRefreshToken) {
          return {
            kind: 'adopted',
            credentials: {
              accessToken: persistedAccessToken,
              refreshToken: persistedRefreshToken,
              clientId: persistedClientId,
              idToken: persistedIdToken,
              expiry: persistedExpiry,
            },
          }
        }

        const effectiveRefreshToken = persistedRefreshToken ?? requestRefreshToken
        const effectiveClientId = persistedClientId ?? requestClientId
        const usedPersistedRefreshToken = persistedRefreshToken !== null
          && persistedRefreshToken !== requestRefreshToken

        let tokens: TokenResponse
        try {
          tokens = await refreshAccessToken(effectiveClientId, effectiveRefreshToken)
        }
        catch (error) {
          const storageChanged = persistedRefreshToken !== null
            && storage.getRefreshToken() !== persistedRefreshToken
          if (version !== sessionVersion.value || requestToken !== token.value || storageChanged)
            return { kind: 'stale' }
          if (error instanceof TokenRefreshError && error.rejected) {
            console.error('OIDC refresh token rejected', errorMessageFrom(error))
            await expireSession(version)
            return { kind: 'failed' }
          }
          console.warn('OIDC token refresh failed, retrying later', errorMessageFrom(error))
          scheduleRefreshRetry()
          return { kind: 'failed' }
        }

        const storageChanged = persistedRefreshToken !== null
          && storage.getRefreshToken() !== persistedRefreshToken
        if (version !== sessionVersion.value || requestToken !== token.value || storageChanged)
          return { kind: 'stale' }
        refreshRetryAttempt = 0
        const nextExpiry = tokens.expires_in ? addSeconds(new Date(), tokens.expires_in).getTime() : persistedExpiry
        storage.setAccessToken(tokens.access_token)
        if (tokens.refresh_token)
          storage.setRefreshToken(tokens.refresh_token)
        if (tokens.expires_in && nextExpiry !== null)
          storage.setTokenExpiry(nextExpiry)

        // Persisted credentials from another tab can belong to a different account.
        // Verify identity before installing them into live store state.
        if (usedPersistedRefreshToken) {
          return {
            kind: 'adopted',
            credentials: {
              accessToken: tokens.access_token,
              refreshToken: tokens.refresh_token ?? effectiveRefreshToken,
              clientId: effectiveClientId,
              idToken: persistedIdToken,
              expiry: nextExpiry,
            },
          }
        }

        token.value = tokens.access_token
        requestToken = tokens.access_token
        if (tokens.refresh_token)
          refreshToken.value = tokens.refresh_token
        if (tokens.expires_in && nextExpiry !== null) {
          tokenExpiry.value = nextExpiry
          scheduleTokenRefresh(tokens.expires_in)
        }
        return { kind: 'rotated', accessToken: tokens.access_token }
      })

      if (outcome.kind === 'stale' || outcome.kind === 'failed')
        return null

      if (outcome.kind === 'adopted') {
        const hasPersistedCredentialsChanged = () =>
          storage.getAccessToken() !== outcome.credentials.accessToken
          || storage.getRefreshToken() !== outcome.credentials.refreshToken

        let data: Awaited<ReturnType<typeof requestAuthSession>>
        try {
          data = await requestAuthSession(outcome.credentials.accessToken)
        }
        catch (error) {
          console.warn('Session request failed', errorMessageFrom(error))
          if (version === sessionVersion.value && requestToken === token.value && !hasPersistedCredentialsChanged()) {
            verifiedSessionVersion.value = 0
            scheduleSessionRetry()
          }
          return null
        }

        if (version !== sessionVersion.value || requestToken !== token.value || hasPersistedCredentialsChanged())
          return null
        stopSessionRetry()
        if (!data) {
          clearAuthState()
          return null
        }

        const accountChanged = Boolean(user.value && user.value.id !== data.user.id)
        if (accountChanged)
          sessionVersion.value += 1

        refreshRetryAttempt = 0
        token.value = outcome.credentials.accessToken
        requestToken = outcome.credentials.accessToken
        refreshToken.value = outcome.credentials.refreshToken
        if (outcome.credentials.clientId)
          oidcClientId.value = outcome.credentials.clientId
        idToken.value = outcome.credentials.idToken
        tokenExpiry.value = outcome.credentials.expiry
        const now = new Date()
        if (outcome.credentials.expiry !== null && isAfter(outcome.credentials.expiry, now))
          scheduleTokenRefresh(differenceInMilliseconds(outcome.credentials.expiry, now) / 1000)
        user.value = data.user
        session.value = data.session
        verifiedSessionVersion.value = sessionVersion.value

        return accountChanged ? null : outcome.credentials.accessToken
      }

      const lookup = await lookupSession(outcome.accessToken)
      if (version !== sessionVersion.value)
        return null
      if (lookup === 'unauthenticated') {
        clearAuthState()
        return null
      }
      // The token endpoint accepted the refresh, so the rotated token is valid
      // even when the session request did not get an answer. Callers can retry
      // their request with it.
      return outcome.accessToken
    })().finally(() => {
      if (inflightRefresh === refresh)
        inflightRefresh = null
    })
    inflightRefresh = refresh
    return refresh
  }

  const { start: startRefreshTimer, stop: stopRefreshTimer } = useTimeoutFn(
    () => { void useAuthStore(pinia).refreshTokenNow() },
    refreshDelayMs,
    { immediate: false },
  )

  // Returning from a suspended tab or after leader handoff can leave the proactive
  // timer behind the token deadline. Triggering the synced refresh action on visibility
  // lets the current leader refresh once before API calls hit 401.
  if (!backend && typeof document !== 'undefined') {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible')
        return
      if (!refreshToken.value || !oidcClientId.value || tokenExpiry.value === null)
        return
      if (!isBefore(new Date(), subMilliseconds(tokenExpiry.value, VISIBILITY_REFRESH_LEAD_MS)))
        void useAuthStore(pinia).refreshTokenNow()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    onScopeDispose(() => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    })
  }

  function scheduleTokenRefresh(expiresInSeconds: number): void {
    stopRefreshTimer()
    // Guard against missing/invalid lifetimes (e.g. token response omitted
    // expires_in). useTimeoutFn with NaN/<=0 delay would fire immediately
    // and spin a refresh loop — skip scheduling instead.
    if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0)
      return
    // Refresh at 80% of lifetime
    refreshDelayMs.value = expiresInSeconds * 0.8 * 1000
    startRefreshTimer()
  }

  /**
   * Reuses the refresh timer for a retry after a failure that can pass.
   * Sign-out, a new sign-in, and a rejected refresh replace or stop this timer.
   */
  function scheduleRefreshRetry(): void {
    stopRefreshTimer()
    refreshDelayMs.value = retryDelayMs(refreshRetryAttempt)
    refreshRetryAttempt += 1
    startRefreshTimer()
  }

  // --- Session retry scheduling ---
  // A session request without an answer leaves `user` unloaded while the token stays valid.
  // Without a retry, identity loads only at the next refresh or a reload.
  // Like the refresh timer, this leader timer stays outside the synced state.

  const sessionRetryDelayMs = ref(0)
  let sessionRetryAttempt = 0
  // The session version that the pending retry belongs to.
  let sessionRetryVersion = 0

  const { start: startSessionRetryTimer, stop: stopSessionRetryTimer } = useTimeoutFn(
    () => {
      const authStore = useAuthStore(pinia)
      // Each version change stops this timer. The check also keeps a retry of an
      // older sign-in from requesting the session of a newer one.
      if (sessionRetryVersion === authStore.sessionVersion)
        void authStore.fetchSession()
    },
    sessionRetryDelayMs,
    { immediate: false },
  )

  /**
   * Requests the session again after a failure that can pass.
   * A definitive session answer, sign-out, a new sign-in, and clearing stop the retry.
   */
  function scheduleSessionRetry(): void {
    stopSessionRetryTimer()
    sessionRetryVersion = sessionVersion.value
    sessionRetryDelayMs.value = retryDelayMs(sessionRetryAttempt)
    sessionRetryAttempt += 1
    startSessionRetryTimer()
  }

  function stopSessionRetry(): void {
    stopSessionRetryTimer()
    sessionRetryAttempt = 0
  }

  /**
   * Restore refresh scheduling from persisted state after page reload.
   * Returns a promise that resolves after an immediate refresh completes
   * (when the persisted token is already expired) so callers can avoid
   * racing `fetchSession()` against a stale Bearer token.
   *
   * Resolves true when a refresh ran. The refresh already requested the
   * session or scheduled a retry, so the caller must not request it again.
   */
  async function restoreRefreshSchedule(): Promise<boolean> {
    if (!refreshToken.value || !oidcClientId.value)
      return false

    if (tokenExpiry.value) {
      const remainingMs = tokenExpiry.value - Date.now()
      if (remainingMs > 0) {
        scheduleTokenRefresh(remainingMs / 1000)
        return false
      }
    }

    // Already expired — refresh synchronously so subsequent requests use fresh token
    await refreshTokenNow()
    return true
  }

  function initialize(): Promise<void> {
    restoring ??= restoreSession().finally(() => {
      sessionRestored.value = true
    })
    return restoring
  }

  async function restoreSession(): Promise<void> {
    if (backend) {
      await backend.initialize()
      return
    }
    if (initialized.value)
      return

    initialized.value = true

    token.value = storage.getAccessToken()
    refreshToken.value = storage.getRefreshToken()
    idToken.value = storage.getIdToken()
    oidcClientId.value = storage.getOidcClientId()
    tokenExpiry.value = storage.getTokenExpiry()

    const hasRefreshToken = !!refreshToken.value
    const hasClientId = !!oidcClientId.value
    if (hasRefreshToken !== hasClientId) {
      sessionVersion.value += 1
      clearAuthState()
      return
    }

    const refreshRan = await restoreRefreshSchedule()
    if (!refreshRan && token.value)
      await fetchSession(token.value)
  }

  async function completeSignIn(tokens: AuthTokenSet): Promise<boolean> {
    sessionVersion.value += 1
    inflightRefresh = null
    refreshRetryAttempt = 0
    stopSessionRetry()
    token.value = tokens.accessToken
    refreshToken.value = tokens.refreshToken ?? null
    idToken.value = tokens.idToken ?? null
    oidcClientId.value = tokens.clientId
    tokenExpiry.value = Number.isFinite(tokens.expiresIn)
      ? Date.now() + tokens.expiresIn * 1000
      : null
    scheduleTokenRefresh(tokens.expiresIn)
    storage.setAccessToken(token.value)
    storage.setRefreshToken(refreshToken.value)
    storage.setIdToken(idToken.value)
    storage.setOidcClientId(oidcClientId.value)
    storage.setTokenExpiry(tokenExpiry.value)

    const lookup = await lookupSession(tokens.accessToken)
    // The server issued this token a moment ago. If it rejects the token now,
    // a refresh cannot help, so the sign-in fails without a refresh.
    if (lookup === 'unauthenticated')
      clearAuthState()
    return lookup === 'authenticated'
  }

  /**
   * Requests the session of the current token and commits the identity.
   *
   * A rejected token with a refresh token present gets one refresh before the
   * state clears. A wrong local clock or an early server-side expiry rejects the
   * access token while the refresh token still works. A session request without
   * an answer keeps the state and resolves false.
   */
  async function fetchSession(accessToken: string | null = token.value): Promise<boolean> {
    if (backend)
      return await backend.fetchSession(accessToken)
    const version = sessionVersion.value
    const lookup = await lookupSession(accessToken)
    if (lookup !== 'unauthenticated')
      return lookup === 'authenticated'

    if (refreshToken.value && oidcClientId.value)
      return !!(await refreshTokenNow(version))

    clearAuthState()
    return false
  }

  /**
   * Requests the session for one token and commits the identity on success.
   * It never clears state, so the refresh flow and `fetchSession` choose their own
   * reaction to a rejected token.
   *
   * A request without an answer schedules a session retry. A stale request does not,
   * because the newer sign-in, refresh, or sign-out owns the session state.
   */
  async function lookupSession(accessToken: string | null): Promise<SessionLookup> {
    if (accessToken !== token.value)
      return 'unavailable'
    const version = sessionVersion.value
    let data: Awaited<ReturnType<typeof requestAuthSession>>
    try {
      data = await requestAuthSession(accessToken)
    }
    catch (error) {
      console.warn('Session request failed', errorMessageFrom(error))
      if (version === sessionVersion.value && accessToken === token.value)
        scheduleSessionRetry()
      return 'unavailable'
    }
    // A refresh can replace the token without changing the user-intent version.
    // Both must still match before identity or failure state is committed.
    if (version !== sessionVersion.value || accessToken !== token.value)
      return 'unavailable'
    stopSessionRetry()
    if (!data)
      return 'unauthenticated'

    user.value = data.user
    session.value = data.session
    verifiedSessionVersion.value = version
    return 'authenticated'
  }

  async function listSessions() {
    if (backend?.listSessions)
      return await backend.listSessions()
    if (backend?.mode === 'cookie') {
      return await authClient.listSessions({
        fetchOptions: {
          credentials: 'include',
          auth: { type: 'Bearer', token: '' },
        },
      })
    }
    const bearer = backend ? await backend.getAccessToken() : token.value
    return await authClient.listSessions({
      fetchOptions: {
        auth: {
          type: 'Bearer',
          token: bearer ?? '',
        },
      },
    })
  }

  /**
   * Signs out locally at once and ends the server session in the background.
   *
   * Local state clears before any server answer, so a slow or unreachable server
   * cannot keep the user signed in. A later sign-in cannot reuse the old server
   * session, because a plain login sends `prompt=login` and a provider login authenticates again.
   */
  async function signOut(): Promise<void> {
    if (backend) {
      await backend.signOut()
      return
    }
    // A refresh in flight can rotate the refresh token on the server first. A revoke
    // of the rotated token deletes every refresh token of this user and client, which
    // signs out other devices. Wait for the refresh, then revoke the current token.
    // Source: @better-auth/oauth-provider dist/index.mjs, revokeRefreshToken and invalidateRefreshFamily.
    if (inflightRefresh)
      await Promise.race([inflightRefresh, delay(SIGN_OUT_REQUEST_TIMEOUT_MS)])

    const idTokenHint = idToken.value
    const clientId = oidcClientId.value
    const bearerToken = token.value
    const refreshTokenToRevoke = refreshToken.value
    sessionVersion.value += 1
    clearAuthState()

    // `keepalive` lets both requests finish when sign-out navigates away or closes the window.
    const init = { keepalive: true, signal: AbortSignal.timeout(SIGN_OUT_REQUEST_TIMEOUT_MS) }
    void Promise.allSettled([
      // Ending the server session does not revoke the refresh token, and the
      // refresh grant does not check the session. Without this revoke, a copied
      // refresh token keeps issuing access tokens until it expires.
      refreshTokenToRevoke && clientId
        ? revokeRefreshToken(clientId, refreshTokenToRevoke, init)
            .catch(error => console.error('Refresh token revocation failed', errorMessageFrom(error)))
        : undefined,
      endServerSession(idTokenHint, clientId, bearerToken, init)
        .then((response) => {
          if (response && !response.ok)
            throw new Error(`Server sign-out failed: ${response.status}`)
        })
        .catch(error => console.error('Server sign-out failed', errorMessageFrom(error))),
    ])
  }

  /**
   * Ends the server session of the signed-in user. Returns null when no credential can identify it.
   *
   * RP-Initiated Logout finds the session through the `sid` claim of the ID token.
   * Without an ID token, Better Auth's `/sign-out` deletes the session only when
   * the access token still carries an active `sid`. Otherwise it answers success and deletes nothing.
   */
  async function endServerSession(idTokenHint: string | null, clientId: string | null, bearerToken: string | null, init: RequestInit): Promise<Response | null> {
    if (idTokenHint && clientId) {
      const url = new URL('/api/auth/oauth2/end-session', SERVER_URL)
      url.searchParams.set('id_token_hint', idTokenHint)
      url.searchParams.set('client_id', clientId)
      return await fetch(url.toString(), { ...init, method: 'GET' })
    }

    if (bearerToken) {
      const url = new URL('/api/auth/sign-out', SERVER_URL)
      return await fetch(url.toString(), {
        ...init,
        method: 'POST',
        headers: { Authorization: `Bearer ${bearerToken}` },
      })
    }

    return null
  }

  /**
   * Clear identity, credentials, and pending refresh work together.
   * Callers advance the version for login/logout intent. Credential rejection
   * keeps it so the matching API request can still ask the user to sign in.
   *
   * Use when: signing out, refresh fails, session is rejected by server, or
   * persisted state is detected inconsistent.
   *
   * Why atomic: `refreshToken` and `oidcClientId` must either both exist or
   * both be absent. A "half-cleared" state (one present, one null) makes
   * `refreshTokenNow()` early-return without attempting refresh, so 401s
   * loop silently until the user lands on a page that calls fetchSession.
   */
  function clearAuthState(): void {
    inflightRefresh = null
    refreshRetryAttempt = 0
    stopRefreshTimer()
    stopSessionRetry()
    user.value = null
    session.value = null
    token.value = null
    refreshToken.value = null
    oidcClientId.value = null
    tokenExpiry.value = null
    idToken.value = null
    storage.clear()
  }

  async function clearAllAuthState(): Promise<void> {
    if (backend) {
      await backend.clearAllAuthState()
      return
    }
    sessionVersion.value += 1
    clearAuthState()
  }

  /** Grants one renderer ownership of a shared login request. */
  async function consumeLoginRequest(): Promise<boolean> {
    if (backend)
      return await backend.consumeLoginRequest()
    if (!needsLogin.value || isAuthenticated.value)
      return false
    needsLogin.value = false
    return true
  }

  /** Publishes a login request on the leader before any renderer can consume it. */
  async function requestLogin(): Promise<void> {
    if (backend) {
      await backend.requestLogin()
      return
    }
    if (isAuthenticated.value)
      return
    needsLogin.value = true
  }

  /** Requests sign-in only if the failed request still belongs to this session. */
  async function expireSession(expectedVersion: number): Promise<void> {
    if (backend) {
      await backend.expireSession(expectedVersion)
      return
    }
    if (expectedVersion !== sessionVersion.value)
      return
    sessionVersion.value += 1
    clearAuthState()
    needsLogin.value = true
  }

  /**
   * Refreshes the balance in the background. A failed request keeps the last balance, the same for a lost network as
   * for an error response, because most callers start it without waiting.
   */
  const updateCredits = async () => {
    if (!isAuthenticated.value)
      return
    const version = sessionVersion.value
    let res: Awaited<ReturnType<typeof client.api.v1.flux.$get>>
    try {
      res = await client.api.v1.flux.$get()
    }
    catch (error) {
      console.warn('Balance refresh failed, keeping the last balance', errorMessageFrom(error))
      return
    }
    if (res.ok) {
      const data = await res.json()
      if (version === sessionVersion.value && isAuthenticated.value) {
        credits.value = data.flux
        capacitorPercent.value = data.capacitorPercent
        capacitorRechargesAt.value = data.capacitorRechargesAt
        fallbackToFlux.value = data.fallbackToFlux
      }
    }
  }

  // This is the only watcher that reacts to an auth-state transition. Each
  // window runs its own lifecycle hooks, while persistence remains owned by
  // the auth commands above.
  watch(
    () => (isAuthenticated.value ? user.value?.id ?? null : null),
    async (authenticatedUserId, previousUserId) => {
      if (previousUserId && previousUserId !== authenticatedUserId) {
        credits.value = 0
        capacitorPercent.value = null
        capacitorRechargesAt.value = null
        fallbackToFlux.value = false
        await dispatchHooks(logoutHooks, 'logout hook error')
      }

      if (authenticatedUserId) {
        // The first run is inside the setup of this store, where a session that the host restored is already here.
        // Pinia fills the store after its setup, and a request before that has no session version, so it is refused.
        void nextTick(updateCredits)
        needsLogin.value = false

        if (authenticatedUserId !== previousUserId)
          await dispatchHooks(authenticatedHooks, 'auth hook error')
      }
      else if (!previousUserId) {
        credits.value = 0
        capacitorPercent.value = null
        capacitorRechargesAt.value = null
        fallbackToFlux.value = false
      }
    },
    { immediate: true },
  )

  async function dispatchHooks(hooks: AuthHook[], errorLabel: string): Promise<void> {
    for (const hook of hooks) {
      try {
        await hook()
      }
      catch (error) {
        console.error(errorLabel, error)
      }
    }
  }

  return {
    user,
    userId,
    session,
    token,
    refreshToken,
    idToken,
    isAuthenticated,
    authMode,
    hasCredentials,
    credits,
    capacitorPercent,
    capacitorRechargesAt,
    fallbackToFlux,
    updateCredits,
    needsLogin,
    onAuthenticated,
    onLogout,

    // OIDC token refresh
    oidcClientId,
    tokenExpiry,
    scheduleTokenRefresh,
    initialize,
    completeSignIn,
    fetchSession,
    listSessions,
    signOut,
    getAccessToken,
    refreshTokenNow,
    sessionRestored,
    sessionVersion,
    verifiedSessionVersion,
    isSessionVerified,
    verifiedSession,
    consumeLoginRequest,
    requestLogin,
    expireSession,
    clearAllAuthState,
  }
}, {
  synced: {
    actions: [
      'initialize',
      'completeSignIn',
      'fetchSession',
      'signOut',
      'refreshTokenNow',
      'clearAllAuthState',
      'expireSession',
      'consumeLoginRequest',
      'requestLogin',
    ],
    state: true,
  },
})
