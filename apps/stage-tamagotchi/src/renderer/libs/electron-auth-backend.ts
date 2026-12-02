import type { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import type { AuthSessionBackend, AuthSessionSnapshot } from '@proj-airi/stage-ui/libs/auth-backend'
import type { Session, User } from 'better-auth'

import type { ElectronAuthLegacyTokens, ElectronAuthSessionSnapshot } from '../../shared/eventa'

import { defineInvoke } from '@moeru/eventa'

import {
  electronAuthClearAll,
  electronAuthConsumeLoginRequest,
  electronAuthExpireSession,
  electronAuthFetchSession,
  electronAuthGetAccessToken,
  electronAuthGetSnapshot,
  electronAuthImportLegacyTokens,
  electronAuthInitialize,
  electronAuthRefreshAccessToken,
  electronAuthRequestLogin,
  electronAuthSignOut,
  electronAuthSnapshotChanged,
} from '../../shared/eventa'

const LEGACY_STORAGE_KEYS = {
  accessToken: 'auth/v1/token',
  refreshToken: 'auth/v1/refresh-token',
  idToken: 'auth/v1/oidc-id-token',
  oidcClientId: 'auth/v1/oidc-client-id',
  tokenExpiry: 'auth/v1/oidc-token-expiry',
} as const

function toAuthSnapshot(wire: ElectronAuthSessionSnapshot): AuthSessionSnapshot {
  return {
    user: wire.user as User | null,
    session: wire.session as Session | null,
    token: wire.token,
    sessionVersion: wire.sessionVersion,
    verifiedSessionVersion: wire.verifiedSessionVersion,
    needsLogin: wire.needsLogin,
  }
}

function readLegacyLocalStorage(): ElectronAuthLegacyTokens | null {
  if (typeof localStorage === 'undefined')
    return null

  const accessToken = localStorage.getItem(LEGACY_STORAGE_KEYS.accessToken)
  const refreshToken = localStorage.getItem(LEGACY_STORAGE_KEYS.refreshToken)
  const idToken = localStorage.getItem(LEGACY_STORAGE_KEYS.idToken)
  const oidcClientId = localStorage.getItem(LEGACY_STORAGE_KEYS.oidcClientId)
  const rawExpiry = localStorage.getItem(LEGACY_STORAGE_KEYS.tokenExpiry)
  const parsedExpiry = rawExpiry ? Number.parseInt(rawExpiry, 10) : Number.NaN
  const tokenExpiry = Number.isFinite(parsedExpiry) ? parsedExpiry : null

  if (!accessToken && !refreshToken)
    return null

  return {
    accessToken,
    refreshToken,
    idToken,
    oidcClientId,
    tokenExpiry,
  }
}

function clearLegacyLocalStorage(): void {
  if (typeof localStorage === 'undefined')
    return
  for (const key of Object.values(LEGACY_STORAGE_KEYS))
    localStorage.removeItem(key)
}

/**
 * Renderer-side auth adapter for Electron.
 *
 * Delegates every session command and token refresh to the singleton main-process
 * AuthManager over Eventa IPC. Renderers never persist refresh tokens or run
 * cross-window refresh locks.
 */
export function createElectronMainAuthBackend(context: ReturnType<typeof getElectronEventaContext>): AuthSessionBackend {
  let currentSnapshot: AuthSessionSnapshot = {
    user: null,
    session: null,
    token: null,
    sessionVersion: 0,
    verifiedSessionVersion: 0,
    needsLogin: false,
  }
  let receivedLiveEvent = false
  const listeners = new Set<(snapshot: AuthSessionSnapshot) => void>()

  const getSnapshotRpc = defineInvoke(context, electronAuthGetSnapshot)
  const initializeRpc = defineInvoke(context, electronAuthInitialize)
  const fetchSessionRpc = defineInvoke(context, electronAuthFetchSession)
  const getAccessTokenRpc = defineInvoke(context, electronAuthGetAccessToken)
  const refreshAccessTokenRpc = defineInvoke(context, electronAuthRefreshAccessToken)
  const signOutRpc = defineInvoke(context, electronAuthSignOut)
  const expireSessionRpc = defineInvoke(context, electronAuthExpireSession)
  const clearAllRpc = defineInvoke(context, electronAuthClearAll)
  const requestLoginRpc = defineInvoke(context, electronAuthRequestLogin)
  const consumeLoginRequestRpc = defineInvoke(context, electronAuthConsumeLoginRequest)
  const importLegacyTokensRpc = defineInvoke(context, electronAuthImportLegacyTokens)

  function publish(snapshot: AuthSessionSnapshot): void {
    currentSnapshot = snapshot
    for (const listener of listeners)
      listener(snapshot)
  }

  context.on(electronAuthSnapshotChanged, (event) => {
    if (!event.body)
      return
    receivedLiveEvent = true
    publish(toAuthSnapshot(event.body))
  })

  // Hydrate initial snapshot asynchronously so follower windows see live state
  // without overwriting a newer push event.
  void getSnapshotRpc().then((snapshot) => {
    if (!receivedLiveEvent && snapshot)
      publish(toAuthSnapshot(snapshot))
  }).catch(() => {})

  return {
    mode: 'token',
    getSnapshot: () => currentSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async initialize() {
      const legacy = readLegacyLocalStorage()
      if (legacy) {
        await importLegacyTokensRpc(legacy)
        clearLegacyLocalStorage()
      }
      await initializeRpc()
      const snapshot = await getSnapshotRpc()
      if (snapshot)
        publish(toAuthSnapshot(snapshot))
    },
    async fetchSession() {
      const result = await fetchSessionRpc()
      const snapshot = await getSnapshotRpc()
      if (snapshot)
        publish(toAuthSnapshot(snapshot))
      return result
    },
    async signOut() {
      await signOutRpc()
    },
    async getAccessToken(expectedVersion) {
      return await getAccessTokenRpc({ expectedVersion })
    },
    async refreshAccessToken(expectedVersion, failedToken) {
      return await refreshAccessTokenRpc({ expectedVersion, failedToken })
    },
    async expireSession(expectedVersion) {
      await expireSessionRpc({ expectedVersion })
    },
    async clearAllAuthState() {
      await clearAllRpc()
    },
    async requestLogin() {
      await requestLoginRpc()
    },
    async consumeLoginRequest() {
      return await consumeLoginRequestRpc()
    },
  }
}
