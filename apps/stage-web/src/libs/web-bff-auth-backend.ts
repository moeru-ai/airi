import type { AuthSessionBackend, AuthSessionSnapshot } from '@proj-airi/stage-ui/libs/auth-backend'

import { differenceInMilliseconds } from 'date-fns'

const LEGACY_WEB_STORAGE_KEYS = [
  'auth/v1/token',
  'auth/v1/refresh-token',
  'auth/v1/oidc-id-token',
  'auth/v1/oidc-client-id',
  'auth/v1/oidc-token-expiry',
] as const

const BFF_CHANNEL_NAME = 'airi:auth:bff-session'
const FOCUS_RECONCILE_MIN_INTERVAL_MS = 30_000
const SIGN_OUT_TIMEOUT_MS = 5_000

interface BffChannelMessage {
  type: 'signed-out' | 'session-updated'
}

export interface WebBffAuthBackendOptions {
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  navigate?: (url: string) => void
  now?: () => Date
}

function clearLegacyWebTokens(): void {
  if (typeof localStorage === 'undefined')
    return
  for (const key of LEGACY_WEB_STORAGE_KEYS)
    localStorage.removeItem(key)
}

function isSessionPayload(value: unknown): value is {
  user: NonNullable<AuthSessionSnapshot['user']>
  session: NonNullable<AuthSessionSnapshot['session']>
} {
  return Boolean(
    value
    && typeof value === 'object'
    && 'user' in value
    && 'session' in value
    && (value as { user?: unknown }).user
    && (value as { session?: unknown }).session,
  )
}

function buildCurrentReturnTo(): string {
  if (typeof window === 'undefined')
    return '/'
  const path = `${window.location.pathname}${window.location.search}${window.location.hash}`
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/bff/') || path.startsWith('/api/auth/'))
    return '/'
  return path
}

/**
 * Browser auth backend backed by the same-origin Cloudflare Worker BFF and
 * Better Auth's HttpOnly session cookie.
 *
 * Holds no access, refresh, or ID tokens in JavaScript or `localStorage`, and
 * coordinates cross-tab sign-out and session reconciliation through BroadcastChannel.
 */
export function createWebBffAuthBackend(options: WebBffAuthBackendOptions = {}): AuthSessionBackend & { dispose: () => void } {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const navigate = options.navigate ?? ((url: string) => {
    window.location.assign(url)
  })
  const now = options.now ?? (() => new Date())

  let snapshot: AuthSessionSnapshot = {
    user: null,
    session: null,
    token: null,
    sessionVersion: 0,
    verifiedSessionVersion: 0,
    needsLogin: false,
  }
  let initialized = false
  let signedOutExplicitly = false
  let lastReconcileAt: Date | null = null
  let inflightFetch: Promise<boolean> | null = null
  let channel: BroadcastChannel | null = null
  const listeners = new Set<(next: AuthSessionSnapshot) => void>()

  function emit(): void {
    const current = { ...snapshot }
    for (const listener of listeners)
      listener(current)
  }

  function broadcast(message: BffChannelMessage): void {
    try {
      channel?.postMessage(message)
    }
    catch {
      // BroadcastChannel delivery is best-effort.
    }
  }

  function clearSnapshot(options?: { needsLogin?: boolean }): void {
    const changed = snapshot.user !== null || snapshot.session !== null || snapshot.needsLogin !== Boolean(options?.needsLogin)
    snapshot = {
      user: null,
      session: null,
      token: null,
      sessionVersion: snapshot.sessionVersion + 1,
      verifiedSessionVersion: snapshot.sessionVersion + 1,
      needsLogin: Boolean(options?.needsLogin),
    }
    if (changed)
      emit()
  }

  async function fetchSession(): Promise<boolean> {
    if (inflightFetch)
      return await inflightFetch

    const requestVersion = snapshot.sessionVersion
    const task = (async () => {
      let response: Response
      try {
        response = await fetchImpl('/api/auth/get-session', {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
        })
      }
      catch {
        return Boolean(snapshot.user && snapshot.session)
      }

      if (requestVersion !== snapshot.sessionVersion)
        return Boolean(snapshot.user && snapshot.session)

      lastReconcileAt = now()

      if (response.status === 401) {
        clearSnapshot()
        return false
      }

      if (!response.ok)
        return Boolean(snapshot.user && snapshot.session)

      let body: unknown
      try {
        body = await response.json()
      }
      catch {
        return Boolean(snapshot.user && snapshot.session)
      }

      if (requestVersion !== snapshot.sessionVersion)
        return Boolean(snapshot.user && snapshot.session)

      if (body === null) {
        clearSnapshot()
        return false
      }

      if (!isSessionPayload(body))
        return Boolean(snapshot.user && snapshot.session)

      signedOutExplicitly = false
      const previousUserId = snapshot.user?.id ?? null
      const nextUserId = body.user.id
      const nextVersion = previousUserId !== nextUserId
        ? snapshot.sessionVersion + 1
        : snapshot.sessionVersion
      snapshot = {
        user: body.user,
        session: body.session,
        token: null,
        sessionVersion: nextVersion,
        verifiedSessionVersion: nextVersion,
        needsLogin: false,
      }
      emit()
      if (previousUserId !== nextUserId)
        broadcast({ type: 'session-updated' })
      return true
    })().finally(() => {
      if (inflightFetch === task)
        inflightFetch = null
    })

    inflightFetch = task
    return await task
  }

  function reconcileIfStale(): void {
    if (lastReconcileAt && differenceInMilliseconds(now(), lastReconcileAt) < FOCUS_RECONCILE_MIN_INTERVAL_MS)
      return
    void fetchSession()
  }

  function handleVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible')
      reconcileIfStale()
  }

  function handleFocus(): void {
    reconcileIfStale()
  }

  function handleChannelMessage(event: MessageEvent<BffChannelMessage>): void {
    if (event.data?.type === 'signed-out') {
      signedOutExplicitly = true
      clearSnapshot()
      return
    }
    if (event.data?.type === 'session-updated')
      void fetchSession()
  }

  function attachBrowserListeners(): void {
    if (typeof BroadcastChannel !== 'undefined' && !channel) {
      channel = new BroadcastChannel(BFF_CHANNEL_NAME)
      channel.addEventListener('message', handleChannelMessage)
    }
    if (typeof document !== 'undefined')
      document.addEventListener('visibilitychange', handleVisibilityChange)
    if (typeof window !== 'undefined')
      window.addEventListener('focus', handleFocus)
  }

  function dispose(): void {
    if (channel) {
      channel.removeEventListener('message', handleChannelMessage)
      channel.close()
      channel = null
    }
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    if (typeof window !== 'undefined')
      window.removeEventListener('focus', handleFocus)
    listeners.clear()
  }

  return {
    mode: 'cookie',
    getSnapshot: () => ({ ...snapshot }),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async initialize() {
      if (initialized)
        return
      initialized = true
      clearLegacyWebTokens()
      attachBrowserListeners()
      await fetchSession()
    },
    fetchSession,
    async signIn(provider) {
      const loginUrl = new URL('/api/auth/login', typeof window !== 'undefined' ? window.location.origin : 'https://airi.moeru.ai')
      loginUrl.searchParams.set('returnTo', buildCurrentReturnTo())
      if (provider)
        loginUrl.searchParams.set('provider', provider)
      if (signedOutExplicitly)
        loginUrl.searchParams.set('prompt', 'login')
      navigate(`${loginUrl.pathname}${loginUrl.search}`)
    },
    async signOut() {
      signedOutExplicitly = true
      clearSnapshot()
      broadcast({ type: 'signed-out' })
      try {
        await fetchImpl('/api/auth/sign-out', {
          method: 'POST',
          credentials: 'include',
          signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS),
        })
      }
      catch {
        // Local state and sibling tabs are already cleared.
      }
    },
    async getAccessToken() {
      return null
    },
    async refreshAccessToken() {
      return null
    },
    async expireSession(expectedVersion) {
      if (expectedVersion !== undefined && expectedVersion !== snapshot.sessionVersion)
        return
      clearSnapshot({ needsLogin: true })
    },
    async clearAllAuthState() {
      clearLegacyWebTokens()
      clearSnapshot()
    },
    async requestLogin() {
      if (snapshot.user && snapshot.session)
        return
      snapshot = { ...snapshot, needsLogin: true }
      emit()
    },
    async consumeLoginRequest() {
      if (!snapshot.needsLogin || (snapshot.user && snapshot.session))
        return false
      snapshot = { ...snapshot, needsLogin: false }
      emit()
      return true
    },
    dispose,
  }
}
