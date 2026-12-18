import type { ResponseTimeoutOptions } from '@proj-airi/stage-shared/request-timeout'

import { DEFAULT_RESPONSE_TIMEOUT_MS, fetchWithResponseTimeout } from '@proj-airi/stage-shared/request-timeout'

import { useAuthStore } from '../stores/auth'
import { getAuthSessionBackend } from './auth-backend'
import { getAnalyticsIdentityHeaders } from './product-signals'
import { AIRI_CHAT_APP_SURFACE_HEADER } from './product-signals/headers'
import { analyticsSurface } from './product-signals/surface'
import { SERVER_URL } from './server'

/**
 * Adds what only the API receives: the analytics identity, and the app surface that the sync metrics group by.
 * Other origins never see either.
 */
function setApiHeaders(headers: Headers) {
  headers.set(AIRI_CHAT_APP_SURFACE_HEADER, analyticsSurface())
  for (const [name, value] of Object.entries(getAnalyticsIdentityHeaders() ?? {}))
    headers.set(name, value)
}

export interface AuthedFetchOptions extends ResponseTimeoutOptions {
  /**
   * Refreshes the access token and retries once after a 401. Default `true`.
   *
   * Set `false` for a request that needs a fresh sign-in, for example account deletion.
   * Its 401 means "sign in again", and a refreshed token cannot change that.
   */
  refreshOn401?: boolean
}

/**
 * Fetch wrapper that attaches platform credentials and, in token mode, refreshes
 * an expired OIDC access token on 401 and retries once.
 *
 * In cookie BFF mode (`backend.mode === 'cookie'`), requests use `credentials: 'include'`
 * without client-side token headers or refresh retries.
 *
 * Request headers apply unless `init.headers` replaces them. Each attempt clones
 * the Request so its body stays available for the retry.
 *
 * Each attempt fails with a `TimeoutError` when the response headers do not arrive
 * within `options.responseTimeoutMs`. The default is {@link DEFAULT_RESPONSE_TIMEOUT_MS}.
 * `options.refreshOn401: false` returns the first 401 without a refresh or a retry.
 */
export async function authedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: AuthedFetchOptions,
): Promise<Response> {
  const backend = getAuthSessionBackend()
  const request = input instanceof Request ? input : undefined
  const timeoutMs = options?.responseTimeoutMs === undefined ? DEFAULT_RESPONSE_TIMEOUT_MS : options.responseTimeoutMs

  if (backend?.mode === 'cookie') {
    const apiTarget = isApiRequest(input)
    const headers = new Headers(init?.headers ?? request?.headers)
    if (apiTarget)
      setApiHeaders(headers)
    const response = await fetchWithResponseTimeout(fetch, request ? request.clone() : input, {
      ...init,
      headers,
      credentials: apiTarget ? 'include' : 'omit',
    }, timeoutMs)
    if (response.status === 401 && apiTarget && options?.refreshOn401 !== false)
      void backend.fetchSession()
    return response
  }

  const authStore = useAuthStore()
  const version = authStore.sessionVersion
  const doFetch = (token: string | null): Promise<Response> => {
    const headers = new Headers(init?.headers ?? request?.headers)
    if (token)
      headers.set('Authorization', `Bearer ${token}`)
    if (isApiRequest(input))
      setApiHeaders(headers)
    return fetchWithResponseTimeout(fetch, request ? request.clone() : input, { ...init, headers, credentials: 'omit' }, timeoutMs)
  }

  const attemptedToken = backend
    ? await backend.getAccessToken(version)
    : authStore.token
  if (version !== authStore.sessionVersion)
    return new Response(null, { status: 401, statusText: 'Session changed before request' })

  const response = await doFetch(attemptedToken)
  if (response.status !== 401 || options?.refreshOn401 === false)
    return response

  // Don't recurse on the token endpoint itself
  const url = typeof input === 'string'
    ? input
    : input instanceof URL ? input.toString() : input.url
  if (url.includes('/oauth2/token'))
    return response

  if (version !== authStore.sessionVersion)
    return response

  // Another concurrent request already rotated the access token. Retry with it
  // before triggering a redundant refresh rotation.
  if (!backend && authStore.token && authStore.token !== attemptedToken) {
    const retriedWithCurrent = await doFetch(authStore.token)
    if (retriedWithCurrent.status !== 401)
      return retriedWithCurrent
  }

  const newToken = backend
    ? await backend.refreshAccessToken(version, attemptedToken)
    : await authStore.refreshTokenNow(version)
  // Refresh checks ownership in the leader or main process. Check again before retrying here.
  if (version !== authStore.sessionVersion)
    return response

  if (!newToken) {
    // The store clears the refresh token when the server rejects it. A remaining
    // refresh token means that the refresh failed for a reason that can pass.
    if (!backend && !authStore.refreshToken)
      await authStore.expireSession(version)
    return response
  }

  return await doFetch(newToken)
}

function resolveBaseOrigin(): string {
  const origin = typeof window !== 'undefined' ? window.location?.origin : undefined
  if (origin && origin !== 'null' && URL.canParse(origin))
    return origin
  return SERVER_URL
}

function isApiRequest(input: RequestInfo | URL): boolean {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL ? input.toString() : input.url
  const baseOrigin = resolveBaseOrigin()
  return new URL(url, baseOrigin).origin === new URL(SERVER_URL, baseOrigin).origin
}
