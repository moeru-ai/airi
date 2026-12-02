import type { ElectronAuthLegacyTokens, ElectronAuthSessionSnapshot, ElectronAuthTokens } from '../../../shared/eventa'
import type { AuthCredentialStorage, AuthStoredCredentials } from './auth-storage'

import { join } from 'node:path'

import { useLogg } from '@guiiai/logg'
import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { errorMessageFrom } from '@moeru/std'
import { addMilliseconds, addSeconds, differenceInMilliseconds, isAfter } from 'date-fns'
import { app, BrowserWindow, ipcMain } from 'electron'
import { delay } from 'es-toolkit'
import { nonEmpty, number, object, optional, pipe, record, safeParse, string, unknown } from 'valibot'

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
} from '../../../shared/eventa'
import { AuthCredentialStorage as DiskAuthCredentialStorage } from './auth-storage'

const log = useLogg('auth-manager').useGlobalConfig()

const DEFAULT_OIDC_CLIENT_ID = import.meta.env.VITE_OIDC_CLIENT_ID || 'airi-stage-electron'
const DEFAULT_SERVER_URL = import.meta.env.VITE_SERVER_URL || 'https://api.airi.build'
const TOKEN_PRE_REFRESH_LEAD_MS = 30_000
const SIGN_OUT_TIMEOUT_MS = 5_000
const RETRY_INITIAL_MS = 30_000
const RETRY_MAX_MS = 5 * 60_000

const TokenEndpointResponseSchema = object({
  access_token: pipe(string(), nonEmpty()),
  refresh_token: optional(string()),
  id_token: optional(string()),
  expires_in: optional(number()),
})

const SessionResponseSchema = object({
  user: record(string(), unknown()),
  session: record(string(), unknown()),
})

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

interface ElectronMainAuthManagerOptions {
  storage: Pick<AuthCredentialStorage, 'load' | 'save' | 'clear'>
  serverUrl?: string
  defaultClientId?: string
  fetchRequest?: FetchLike
}

type SessionLookupOutcome = 'authenticated' | 'unauthenticated' | 'unavailable'

class MainTokenRefreshError extends Error {
  readonly rejected: boolean

  constructor(message: string, rejected: boolean) {
    super(message)
    this.name = 'MainTokenRefreshError'
    this.rejected = rejected
  }
}

function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_INITIAL_MS * 2 ** attempt, RETRY_MAX_MS)
}

/**
 * Single-process authority for Electron OIDC credentials and session state.
 *
 * Keeps refresh tokens and ID tokens strictly inside the Electron main process
 * (persisted via `safeStorage`), serializes token refresh without cross-window
 * locks or `pinia-plugin-synced`, and broadcasts read-only snapshots to windows.
 */
export class ElectronMainAuthManager {
  private readonly storage: Pick<AuthCredentialStorage, 'load' | 'save' | 'clear'>
  private readonly serverUrl: string
  private readonly defaultClientId: string
  private readonly fetchRequest: FetchLike
  private readonly listeners = new Set<(snapshot: ElectronAuthSessionSnapshot) => void>()

  private user: Record<string, unknown> | null = null
  private session: Record<string, unknown> | null = null
  private accessToken: string | null = null
  private refreshToken: string | null = null
  private idToken: string | null = null
  private oidcClientId: string | null = null
  private tokenExpiry: number | null = null
  private sessionVersion = 0
  private verifiedSessionVersion = 0
  private needsLogin = false
  private initialized = false

  private inflightRefresh: Promise<string | null> | null = null
  private initializePromise: Promise<void> | null = null
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private sessionRetryTimer: ReturnType<typeof setTimeout> | null = null
  private refreshRetryAttempt = 0
  private sessionRetryAttempt = 0

  constructor(options: ElectronMainAuthManagerOptions) {
    this.storage = options.storage
    this.serverUrl = options.serverUrl ?? DEFAULT_SERVER_URL
    this.defaultClientId = options.defaultClientId ?? DEFAULT_OIDC_CLIENT_ID
    this.fetchRequest = options.fetchRequest ?? globalThis.fetch
  }

  getSnapshot(): ElectronAuthSessionSnapshot {
    return {
      user: this.user,
      session: this.session,
      token: this.accessToken,
      sessionVersion: this.sessionVersion,
      verifiedSessionVersion: this.verifiedSessionVersion,
      needsLogin: this.needsLogin,
    }
  }

  subscribe(listener: (snapshot: ElectronAuthSessionSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitSnapshot(): void {
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners)
      listener(snapshot)
  }

  private persistCredentials(): void {
    const payload: AuthStoredCredentials = {
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      idToken: this.idToken,
      oidcClientId: this.oidcClientId,
      tokenExpiry: this.tokenExpiry,
    }
    this.storage.save(payload)
  }

  private stopRefreshTimer(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
  }

  private stopSessionRetry(): void {
    this.sessionRetryAttempt = 0
    if (this.sessionRetryTimer) {
      clearTimeout(this.sessionRetryTimer)
      this.sessionRetryTimer = null
    }
  }

  private scheduleRefresh(expiresInSeconds: number): void {
    this.stopRefreshTimer()
    if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0)
      return
    const delayMs = Math.max(1000, Math.floor(expiresInSeconds * 0.8 * 1000))
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refreshAccessToken()
    }, delayMs)
  }

  private scheduleRefreshRetry(): void {
    this.stopRefreshTimer()
    const delayMs = retryDelayMs(this.refreshRetryAttempt)
    this.refreshRetryAttempt += 1
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      void this.refreshAccessToken()
    }, delayMs)
  }

  private scheduleSessionRetry(): void {
    if (this.sessionRetryTimer)
      clearTimeout(this.sessionRetryTimer)
    const delayMs = retryDelayMs(this.sessionRetryAttempt)
    this.sessionRetryAttempt += 1
    this.sessionRetryTimer = setTimeout(() => {
      this.sessionRetryTimer = null
      if (this.accessToken)
        void this.fetchSession()
    }, delayMs)
  }

  private clearLocalState(): void {
    this.inflightRefresh = null
    this.refreshRetryAttempt = 0
    this.stopRefreshTimer()
    this.stopSessionRetry()
    this.user = null
    this.session = null
    this.accessToken = null
    this.refreshToken = null
    this.idToken = null
    this.oidcClientId = null
    this.tokenExpiry = null
    this.storage.clear()
  }

  async initialize(): Promise<void> {
    if (this.initializePromise)
      return await this.initializePromise
    if (this.initialized)
      return

    this.initializePromise = (async () => {
      this.initialized = true

      const persisted = this.storage.load()
      if (!persisted)
        return

      this.accessToken = persisted.accessToken
      this.refreshToken = persisted.refreshToken
      this.idToken = persisted.idToken
      this.oidcClientId = persisted.oidcClientId
      this.tokenExpiry = persisted.tokenExpiry

      const hasRefresh = Boolean(this.refreshToken)
      const hasClientId = Boolean(this.oidcClientId)
      if (hasRefresh !== hasClientId) {
        this.sessionVersion += 1
        this.clearLocalState()
        this.emitSnapshot()
        return
      }

      this.emitSnapshot()
      await this.restoreRefreshSchedule()
    })()

    try {
      await this.initializePromise
    }
    finally {
      this.initializePromise = null
    }
  }

  async importLegacyTokens(legacy: ElectronAuthLegacyTokens): Promise<boolean> {
    if (this.accessToken || this.refreshToken || this.storage.load())
      return false
    if (!legacy.accessToken && !legacy.refreshToken)
      return false

    this.initialized = true
    this.sessionVersion += 1
    this.accessToken = legacy.accessToken
    this.refreshToken = legacy.refreshToken
    this.idToken = legacy.idToken
    this.oidcClientId = legacy.oidcClientId ?? (legacy.refreshToken ? this.defaultClientId : null)
    this.tokenExpiry = legacy.tokenExpiry
    this.persistCredentials()
    this.emitSnapshot()

    await this.restoreRefreshSchedule()
    return true
  }

  private async restoreRefreshSchedule(): Promise<void> {
    if (this.refreshToken && this.oidcClientId) {
      const now = new Date()
      if (this.tokenExpiry !== null && isAfter(this.tokenExpiry, addMilliseconds(now, TOKEN_PRE_REFRESH_LEAD_MS))) {
        this.scheduleRefresh(differenceInMilliseconds(this.tokenExpiry, now) / 1000)
        if (this.accessToken)
          await this.fetchSession()
        return
      }
      await this.refreshAccessToken()
      return
    }

    if (this.accessToken)
      await this.fetchSession()
  }

  async completeSignIn(tokens: ElectronAuthTokens, clientId = this.defaultClientId): Promise<boolean> {
    this.initialized = true
    this.sessionVersion += 1
    const version = this.sessionVersion
    this.inflightRefresh = null
    this.refreshRetryAttempt = 0
    this.stopSessionRetry()
    this.needsLogin = false

    this.user = null
    this.session = null
    this.accessToken = tokens.accessToken
    this.refreshToken = tokens.refreshToken ?? null
    this.idToken = tokens.idToken ?? null
    this.oidcClientId = clientId
    this.tokenExpiry = Number.isFinite(tokens.expiresIn)
      ? addSeconds(new Date(), tokens.expiresIn).getTime()
      : null
    this.scheduleRefresh(tokens.expiresIn)
    this.persistCredentials()
    this.emitSnapshot()

    const lookup = await this.lookupSession(tokens.accessToken)
    if (version !== this.sessionVersion)
      return false
    if (lookup === 'unauthenticated') {
      this.clearLocalState()
      this.emitSnapshot()
    }
    return lookup === 'authenticated'
  }

  async fetchSession(): Promise<boolean> {
    const version = this.sessionVersion
    const attemptedToken = this.accessToken
    const lookup = await this.lookupSession(attemptedToken)
    if (version !== this.sessionVersion)
      return false
    if (lookup !== 'unauthenticated')
      return lookup === 'authenticated'

    if (this.refreshToken && this.oidcClientId)
      return Boolean(await this.refreshAccessToken(version, attemptedToken))

    this.clearLocalState()
    this.emitSnapshot()
    return false
  }

  async getAccessToken(expectedVersion = this.sessionVersion): Promise<string | null> {
    if (expectedVersion !== this.sessionVersion)
      return null

    if (
      this.refreshToken
      && this.oidcClientId
      && this.tokenExpiry !== null
      && !isAfter(this.tokenExpiry, addMilliseconds(new Date(), TOKEN_PRE_REFRESH_LEAD_MS))
    ) {
      const refreshed = await this.refreshAccessToken(expectedVersion)
      if (refreshed)
        return refreshed
      if (
        expectedVersion === this.sessionVersion
        && this.accessToken
        && this.tokenExpiry !== null
        && isAfter(this.tokenExpiry, new Date())
      ) {
        return this.accessToken
      }
      return null
    }

    return this.accessToken
  }

  async refreshAccessToken(expectedVersion = this.sessionVersion, failedToken?: string | null): Promise<string | null> {
    if (expectedVersion !== this.sessionVersion)
      return null

    // Another concurrent 401 or proactive refresh already rotated the access token.
    if (
      failedToken !== undefined
      && this.accessToken
      && this.accessToken !== failedToken
      && (this.tokenExpiry === null || isAfter(this.tokenExpiry, addMilliseconds(new Date(), TOKEN_PRE_REFRESH_LEAD_MS)))
    ) {
      return this.accessToken
    }

    if (this.inflightRefresh)
      return await this.inflightRefresh

    if (!this.refreshToken || !this.oidcClientId) {
      if (failedToken !== undefined && this.accessToken && this.accessToken === failedToken)
        await this.expireSession(expectedVersion)
      return null
    }

    const version = expectedVersion
    const requestToken = this.accessToken
    const requestRefreshToken = this.refreshToken
    const requestClientId = this.oidcClientId

    const refreshPromise = (async () => {
      let rotated: { accessToken: string, refreshToken?: string, idToken?: string, expiresIn?: number }
      try {
        rotated = await this.exchangeRefreshToken(requestClientId, requestRefreshToken)
      }
      catch (error) {
        if (version !== this.sessionVersion || requestToken !== this.accessToken)
          return null
        if (error instanceof MainTokenRefreshError && error.rejected) {
          log.withError(error).error('OIDC refresh token rejected in main process')
          await this.expireSession(version)
          return null
        }
        log.withError(error).warn('OIDC token refresh failed in main process, retrying later')
        this.scheduleRefreshRetry()
        return null
      }

      if (version !== this.sessionVersion || requestToken !== this.accessToken)
        return null

      this.refreshRetryAttempt = 0
      this.accessToken = rotated.accessToken
      if (rotated.refreshToken)
        this.refreshToken = rotated.refreshToken
      if (rotated.idToken)
        this.idToken = rotated.idToken
      if (rotated.expiresIn) {
        this.tokenExpiry = addSeconds(new Date(), rotated.expiresIn).getTime()
        this.scheduleRefresh(rotated.expiresIn)
      }
      this.persistCredentials()
      this.emitSnapshot()

      const lookup = await this.lookupSession(rotated.accessToken)
      if (version !== this.sessionVersion)
        return null
      if (lookup === 'unauthenticated') {
        this.clearLocalState()
        this.emitSnapshot()
        return null
      }
      return rotated.accessToken
    })().finally(() => {
      if (this.inflightRefresh === refreshPromise)
        this.inflightRefresh = null
    })

    this.inflightRefresh = refreshPromise
    return await refreshPromise
  }

  async expireSession(expectedVersion = this.sessionVersion): Promise<void> {
    if (expectedVersion !== this.sessionVersion)
      return
    this.sessionVersion += 1
    this.clearLocalState()
    this.needsLogin = true
    this.emitSnapshot()
  }

  async clearAllAuthState(): Promise<void> {
    this.sessionVersion += 1
    this.clearLocalState()
    this.needsLogin = false
    this.emitSnapshot()
  }

  async requestLogin(): Promise<void> {
    if (this.user && this.session)
      return
    this.needsLogin = true
    this.emitSnapshot()
  }

  async consumeLoginRequest(): Promise<boolean> {
    if (!this.needsLogin || (this.user && this.session))
      return false
    this.needsLogin = false
    this.emitSnapshot()
    return true
  }

  async signOut(): Promise<void> {
    if (this.inflightRefresh)
      await Promise.race([this.inflightRefresh, delay(SIGN_OUT_TIMEOUT_MS)])

    const idTokenHint = this.idToken
    const clientId = this.oidcClientId
    const bearerToken = this.accessToken
    const refreshTokenToRevoke = this.refreshToken

    this.sessionVersion += 1
    this.clearLocalState()
    this.needsLogin = false
    this.emitSnapshot()

    const signal = AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS)
    void Promise.allSettled([
      refreshTokenToRevoke && clientId
        ? this.revokeRefreshToken(clientId, refreshTokenToRevoke, signal)
        : Promise.resolve(),
      this.endServerSession(idTokenHint, clientId, bearerToken, signal),
    ]).then(([revokeResult, endSessionResult]) => {
      if (revokeResult.status === 'rejected')
        log.withError(revokeResult.reason).error('Refresh token revocation failed', errorMessageFrom(revokeResult.reason))
      if (endSessionResult.status === 'rejected')
        log.withError(endSessionResult.reason).error('Server sign-out failed', errorMessageFrom(endSessionResult.reason))
    })
  }

  dispose(): void {
    this.stopRefreshTimer()
    this.stopSessionRetry()
    this.listeners.clear()
  }

  private async lookupSession(accessToken: string | null): Promise<SessionLookupOutcome> {
    if (!accessToken || accessToken !== this.accessToken)
      return 'unavailable'

    const version = this.sessionVersion
    let response: Response
    try {
      response = await this.fetchRequest(new URL('/api/auth/get-session', this.serverUrl), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        signal: AbortSignal.timeout(10_000),
      })
    }
    catch (error) {
      log.withError(error).warn('Session request failed in main process', errorMessageFrom(error))
      if (version === this.sessionVersion && accessToken === this.accessToken)
        this.scheduleSessionRetry()
      return 'unavailable'
    }

    if (version !== this.sessionVersion || accessToken !== this.accessToken)
      return 'unavailable'

    if (response.status === 401) {
      this.stopSessionRetry()
      return 'unauthenticated'
    }

    if (!response.ok) {
      if (version === this.sessionVersion && accessToken === this.accessToken)
        this.scheduleSessionRetry()
      return 'unavailable'
    }

    let body: unknown
    try {
      body = await response.json()
    }
    catch {
      if (version === this.sessionVersion && accessToken === this.accessToken)
        this.scheduleSessionRetry()
      return 'unavailable'
    }

    if (version !== this.sessionVersion || accessToken !== this.accessToken)
      return 'unavailable'

    if (body === null) {
      this.stopSessionRetry()
      return 'unauthenticated'
    }

    const parsed = safeParse(SessionResponseSchema, body)
    if (!parsed.success) {
      if (version === this.sessionVersion && accessToken === this.accessToken)
        this.scheduleSessionRetry()
      return 'unavailable'
    }

    this.stopSessionRetry()
    this.user = parsed.output.user
    this.session = parsed.output.session
    this.verifiedSessionVersion = version
    this.needsLogin = false
    this.emitSnapshot()
    return 'authenticated'
  }

  private async exchangeRefreshToken(clientId: string, refreshToken: string) {
    const response = await this.fetchRequest(new URL('/api/auth/oauth2/token', this.serverUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        resource: this.serverUrl,
      }),
      signal: AbortSignal.timeout(15_000),
    })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      const rejected = response.status === 400 || response.status === 401
      throw new MainTokenRefreshError(`Token refresh failed: ${response.status} ${errorText}`, rejected)
    }

    const parsed = safeParse(TokenEndpointResponseSchema, await response.json().catch(() => null))
    if (!parsed.success)
      throw new MainTokenRefreshError('Token refresh returned an invalid payload', false)

    return {
      accessToken: parsed.output.access_token,
      refreshToken: parsed.output.refresh_token,
      idToken: parsed.output.id_token,
      expiresIn: parsed.output.expires_in,
    }
  }

  private async revokeRefreshToken(clientId: string, refreshToken: string, signal: AbortSignal): Promise<void> {
    const response = await this.fetchRequest(new URL('/api/auth/oauth2/revoke', this.serverUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: refreshToken,
        token_type_hint: 'refresh_token',
        client_id: clientId,
      }),
      signal,
    })
    if (!response.ok)
      throw new Error(`Token revocation failed: ${response.status}`)
  }

  private async endServerSession(
    idTokenHint: string | null,
    clientId: string | null,
    bearerToken: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    if (idTokenHint && clientId) {
      const url = new URL('/api/auth/oauth2/end-session', this.serverUrl)
      url.searchParams.set('id_token_hint', idTokenHint)
      url.searchParams.set('client_id', clientId)
      const response = await this.fetchRequest(url, { method: 'GET', signal })
      if (!response.ok)
        throw new Error(`Server sign-out failed: ${response.status}`)
      return
    }

    if (bearerToken) {
      const response = await this.fetchRequest(new URL('/api/auth/sign-out', this.serverUrl), {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearerToken}` },
        signal,
      })
      if (!response.ok)
        throw new Error(`Server sign-out failed: ${response.status}`)
    }
  }
}

let activeAuthManager: ElectronMainAuthManager | null = null

export function getActiveElectronAuthManager(): ElectronMainAuthManager | null {
  return activeAuthManager
}

/**
 * Installs the singleton main-process AuthManager and wires its Eventa IPC
 * handlers and multi-window snapshot broadcasts.
 */
export function setupElectronAuthManager(
  context: ReturnType<typeof createContext>['context'],
  manager?: ElectronMainAuthManager,
): ElectronMainAuthManager {
  const authManager = manager ?? new ElectronMainAuthManager({
    storage: new DiskAuthCredentialStorage(join(app.getPath('userData'), 'auth-credentials.bin')),
  })
  activeAuthManager = authManager

  // NOTICE:
  // An unbound Eventa main context sends only to the sender of an incoming call.
  // Auth state snapshots push to every open BrowserWindow via per-window contexts.
  // Source: @moeru/eventa/adapters/electron/main createContext.
  // Remove when Eventa supports broadcasts from an unbound main context.
  const windowContexts = new WeakMap<BrowserWindow, ReturnType<typeof createContext>>()
  authManager.subscribe((snapshot) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed())
        continue
      let target = windowContexts.get(window)
      if (!target) {
        target = createContext(ipcMain, window, { onlySameWindow: true })
        windowContexts.set(window, target)
      }
      void target.context.emit(electronAuthSnapshotChanged, snapshot).catch((error) => {
        log.withError(error).warn('Failed to broadcast auth snapshot to window')
      })
    }
  })

  defineInvokeHandler(context, electronAuthGetSnapshot, () => authManager.getSnapshot())
  defineInvokeHandler(context, electronAuthInitialize, () => authManager.initialize())
  defineInvokeHandler(context, electronAuthFetchSession, () => authManager.fetchSession())
  defineInvokeHandler(context, electronAuthGetAccessToken, payload => authManager.getAccessToken(payload?.expectedVersion))
  defineInvokeHandler(context, electronAuthRefreshAccessToken, payload => authManager.refreshAccessToken(payload?.expectedVersion, payload?.failedToken))
  defineInvokeHandler(context, electronAuthSignOut, () => authManager.signOut())
  defineInvokeHandler(context, electronAuthExpireSession, payload => authManager.expireSession(payload?.expectedVersion))
  defineInvokeHandler(context, electronAuthClearAll, () => authManager.clearAllAuthState())
  defineInvokeHandler(context, electronAuthRequestLogin, () => authManager.requestLogin())
  defineInvokeHandler(context, electronAuthConsumeLoginRequest, () => authManager.consumeLoginRequest())
  defineInvokeHandler(context, electronAuthImportLegacyTokens, legacy => authManager.importLegacyTokens(legacy))

  app.on('before-quit', () => {
    authManager.dispose()
    if (activeAuthManager === authManager)
      activeAuthManager = null
  })

  return authManager
}
