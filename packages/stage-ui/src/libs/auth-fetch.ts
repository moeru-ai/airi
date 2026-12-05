import type { ResponseTimeoutOptions } from './request-timeout'

import { useAuthStore } from '../stores/auth'
import { getAuthSessionBackend } from './auth-backend'
import { getAnalyticsIdentityHeaders } from './product-signals'
import { DEFAULT_RESPONSE_TIMEOUT_MS, fetchWithResponseTimeout } from './request-timeout'
import { SERVER_URL } from './server'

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
 */
export async function authedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: ResponseTimeoutOptions,
): Promise<Response> {
  const backend = getAuthSessionBackend()
  const request = input instanceof Request ? input : undefined
  const timeoutMs = options?.responseTimeoutMs === undefined ? DEFAULT_RESPONSE_TIMEOUT_MS : options.responseTimeoutMs

  if (backend?.mode === 'cookie') {
    const apiTarget = isApiRequest(input)
    const headers = new Headers(init?.headers ?? request?.headers)
    const identityHeaders = apiTarget ? getAnalyticsIdentityHeaders() : null
    if (identityHeaders) {
      for (const [name, value] of Object.entries(identityHeaders))
        headers.set(name, value)
    }
    const response = await fetchWithResponseTimeout(fetch, request ? request.clone() : input, {
      ...init,
      headers,
      credentials: apiTarget ? 'include' : 'omit',
    }, timeoutMs)
    if (response.status === 401 && apiTarget)
      void backend.fetchSession()
    return response
  }

  const authStore = useAuthStore()
  const version = authStore.sessionVersion
  const doFetch = (token: string | null): Promise<Response> => {
    const headers = new Headers(init?.headers ?? request?.headers)
    if (token)
      headers.set('Authorization', `Bearer ${token}`)
    // Only the API receives the analytics identity. Other origins never see the ids.
    const identityHeaders = isApiRequest(input) ? getAnalyticsIdentityHeaders() : null
    if (identityHeaders) {
      for (const [name, value] of Object.entries(identityHeaders))
        headers.set(name, value)
    }
    return fetchWithResponseTimeout(fetch, request ? request.clone() : input, { ...init, headers, credentials: 'omit' }, timeoutMs)
  }

  const attemptedToken = backend
    ? await backend.getAccessToken(version)
    : authStore.token
  if (version !== authStore.sessionVersion)
    return new Response(null, { status: 401, statusText: 'Session changed before request' })

  const response = await doFetch(attemptedToken)
  if (response.status !== 401)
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
