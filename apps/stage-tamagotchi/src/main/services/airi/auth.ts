import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { BrowserWindow } from 'electron'

import type { ElectronAuthStatus, ElectronAuthTokens } from '../../../shared/eventa'

import { useLogg } from '@guiiai/logg'
import { defineInvokeHandler } from '@moeru/eventa'
import { errorMessageFrom } from '@moeru/std'
import { onWindowClosed } from '@proj-airi/electron-vueuse/main'
import {
  generateCodeChallenge,
  generateCodeVerifier,
  generateState,
} from '@proj-airi/stage-shared/auth'
import { DEFAULT_RESPONSE_TIMEOUT_MS, fetchWithResponseTimeout } from '@proj-airi/stage-shared/request-timeout'
import { shell } from 'electron'

import {
  electronAuthCallbackError,
  electronAuthGetStatus,
  electronAuthLogout,
  electronAuthStartLogin,
  electronAuthStatus,
} from '../../../shared/eventa'
import { getActiveElectronAuthManager } from './auth-manager'
import { startLoopbackServer } from './http-server/http/auth'

const log = useLogg('auth-service').useGlobalConfig()

type MainContext = ReturnType<typeof createContext>['context']

// OIDC configuration for the Electron client.
const OIDC_CLIENT_ID = import.meta.env.VITE_OIDC_CLIENT_ID || 'airi-stage-electron'
const OIDC_SCOPES = 'openid profile email offline_access'
const SERVER_URL = import.meta.env.VITE_SERVER_URL || 'https://api.airi.build'
const OIDC_AUTHORIZE_PATH = '/api/auth/oauth2/authorize'
const OIDC_TOKEN_PATH = '/api/auth/oauth2/token'

// One main-process attempt owns the callback across all renderer windows.
// Replacement, logout, and owner closure invalidate it before cleanup. Async
// continuations can publish results or clear ownership only while it is current.
interface LoginAttempt {
  attemptId: string
  window: BrowserWindow
  controller: AbortController
  closeLoopback?: () => void
}

let activeAttempt: LoginAttempt | undefined
const authContexts = new Set<MainContext>()
let authStatus: ElectronAuthStatus | undefined
let feedbackExpiresAt = 0

function publishAuthStatus(status: ElectronAuthStatus) {
  authStatus = status
  feedbackExpiresAt = status.state === 'success' ? Date.now() + 3000 : 0
  for (const context of authContexts)
    context.emit(electronAuthStatus, status)
}

function cancelLogin(): void {
  const attempt = activeAttempt
  activeAttempt = undefined
  attempt?.controller.abort()
  attempt?.closeLoopback?.()
}

/**
 * Owns OIDC entry and main-process completion for one window. Login opens the
 * system browser, exchanges the loopback code, and confirms the session inside
 * `ElectronMainAuthManager` without sending raw refresh or ID tokens over IPC.
 */
export function createAuthService(params: {
  context: MainContext
  window: BrowserWindow
  authManager?: { completeSignIn: (tokens: ElectronAuthTokens, clientId?: string) => Promise<boolean> }
}): void {
  authContexts.add(params.context)
  onWindowClosed(params.window, () => {
    authContexts.delete(params.context)
    const attempt = activeAttempt
    if (attempt?.window !== params.window)
      return
    if (authStatus?.state === 'waiting' || authStatus?.state === 'confirming') {
      cancelLogin()
      publishAuthStatus({ attemptId: attempt.attemptId, state: 'error' })
    }
  })
  defineInvokeHandler(params.context, electronAuthGetStatus, (_, options) => {
    if (params.window.webContents.id !== options?.raw.ipcMainEvent.sender.id)
      return
    // Success is a short notification, not a persisted sign-in banner.
    return feedbackExpiresAt && Date.now() > feedbackExpiresAt ? undefined : authStatus
  })
  defineInvokeHandler(params.context, electronAuthStartLogin, async (_, options) => {
    if (params.window.webContents.id !== options?.raw.ipcMainEvent.sender.id) {
      return
    }

    cancelLogin()
    const attempt: LoginAttempt = { attemptId: generateState(), window: params.window, controller: new AbortController() }
    activeAttempt = attempt
    publishAuthStatus({ attemptId: attempt.attemptId, state: 'waiting' })

    try {
      const codeVerifier = generateCodeVerifier()
      const codeChallenge = await generateCodeChallenge(codeVerifier)
      if (activeAttempt !== attempt)
        return
      const state = generateState()

      const redirectUri = `${SERVER_URL}/api/auth/oidc/electron-callback`
      const loopback = await startLoopbackServer(state)
      attempt.closeLoopback = loopback.close
      // Handle rejection before cancellation or browser launch can close the server.
      // IPC returns when the browser opens; this task owns callback completion.
      void loopback.result.then(async ({ code }) => {
        if (activeAttempt !== attempt)
          return
        const tokens = await exchangeCode(code, codeVerifier, redirectUri, attempt.controller.signal)
        if (activeAttempt !== attempt)
          return
        publishAuthStatus({ attemptId: attempt.attemptId, state: 'confirming' })
        const authManager = params.authManager ?? getActiveElectronAuthManager()
        if (!authManager) {
          const message = 'Main auth manager is not initialized'
          activeAttempt = undefined
          publishAuthStatus({
            attemptId: attempt.attemptId,
            state: 'error',
            error: message,
          })
          params.context.emit(electronAuthCallbackError, { error: message })
          return
        }
        const confirmed = await authManager.completeSignIn(tokens, OIDC_CLIENT_ID)
        if (activeAttempt !== attempt)
          return
        activeAttempt = undefined
        if (confirmed) {
          publishAuthStatus({ attemptId: attempt.attemptId, state: 'success' })
        }
        else {
          const message = 'Sign-in could not be confirmed'
          publishAuthStatus({
            attemptId: attempt.attemptId,
            state: 'error',
            error: message,
          })
          params.context.emit(electronAuthCallbackError, { error: message })
        }
        log.log('OIDC token exchange and main-process session confirmation completed')
      }).catch((error) => {
        if (activeAttempt !== attempt)
          return
        publishAuthStatus({ attemptId: attempt.attemptId, state: 'error', error: errorMessageFrom(error) ?? 'Sign-in failed' })
        activeAttempt = undefined
        log.withError(error).error('OIDC signing in failed')
        params.context.emit(electronAuthCallbackError, { error: errorMessageFrom(error) ?? 'OIDC signing in failed' })
      }).finally(() => {
        loopback.close()
      })
      if (activeAttempt !== attempt) {
        loopback.close()
        return
      }

      // Use the server-side relay as redirect_uri. The relay page serves HTML
      // that forwards the authorization code to the loopback via JS fetch().
      // The loopback port is encoded in the state parameter as "{port}:{state}".
      const stateWithPort = `${loopback.port}:${state}`

      // Build authorization URL
      // NOTICE: prompt=login forces the authorization server to show the login
      // page even if the system browser has an existing session cookie. Without
      // this, the OIDC flow auto-completes silently using the stale cookie.
      const url = new URL(OIDC_AUTHORIZE_PATH, SERVER_URL)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', OIDC_CLIENT_ID)
      url.searchParams.set('redirect_uri', redirectUri)
      url.searchParams.set('scope', OIDC_SCOPES)
      url.searchParams.set('state', stateWithPort)
      url.searchParams.set('code_challenge', codeChallenge)
      url.searchParams.set('code_challenge_method', 'S256')
      url.searchParams.set('prompt', 'login')
      url.searchParams.set('resource', SERVER_URL)

      await shell.openExternal(url.toString())
    }
    catch (error) {
      if (activeAttempt !== attempt)
        return
      cancelLogin()
      publishAuthStatus({ attemptId: attempt.attemptId, state: 'error', error: errorMessageFrom(error) ?? 'Sign-in failed' })
      log.withError(error).error('Failed to start OIDC signing in flow')
      params.context.emit(electronAuthCallbackError, { error: errorMessageFrom(error) ?? 'OIDC signing in failed' })
    }
  })

  defineInvokeHandler(params.context, electronAuthLogout, async (_, options) => {
    if (params.window.webContents.id !== options?.raw.ipcMainEvent.sender.id) {
      return
    }

    const attempt = activeAttempt
    cancelLogin()
    if (attempt && (authStatus?.state === 'waiting' || authStatus?.state === 'confirming'))
      publishAuthStatus({ attemptId: attempt.attemptId, state: 'error' })
  })
}

interface TokenExchangeResult {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresIn: number
}

async function exchangeCode(code: string, codeVerifier: string, redirectUri: string, signal: AbortSignal): Promise<TokenExchangeResult> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: OIDC_CLIENT_ID,
    code_verifier: codeVerifier,
    resource: SERVER_URL,
  })

  const response = await fetchWithResponseTimeout(fetch, new URL(OIDC_TOKEN_PATH, SERVER_URL), {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  }, DEFAULT_RESPONSE_TIMEOUT_MS)

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Token exchange failed (${response.status}): ${text}`)
  }

  const data = await response.json() as Record<string, unknown>
  return {
    accessToken: data.access_token as string,
    refreshToken: data.refresh_token as string | undefined,
    idToken: data.id_token as string | undefined,
    expiresIn: data.expires_in as number,
  }
}
