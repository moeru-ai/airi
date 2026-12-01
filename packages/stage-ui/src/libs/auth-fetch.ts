import { useAuthStore } from '../stores/auth'
import { getAnalyticsIdentityHeaders } from './product-signals'
import { SERVER_URL } from './server'

/**
 * Fetch wrapper that refreshes an expired OIDC access token on 401 and retries once.
 * Concurrent callers share one refresh through the auth store's `refreshTokenNow()` action.
 *
 * If another request already rotated the token while this call was in flight, this wrapper
 * retries with the newer token first instead of triggering another rotation.
 *
 * Local auth clears only when refresh fails with a rejected or missing refresh token. A 401
 * after a freshly minted access token is returned as-is so endpoint-level 401s do not sign
 * the user out.
 *
 * Request headers apply unless `init.headers` replaces them. Each attempt clones
 * the Request so its body stays available for the retry.
 */
export async function authedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const authStore = useAuthStore()
  const version = authStore.sessionVersion
  const request = input instanceof Request ? input : undefined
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
    return fetch(request ? request.clone() : input, { ...init, headers, credentials: 'omit' })
  }

  const attemptedToken = authStore.token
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
  if (authStore.token && authStore.token !== attemptedToken) {
    const retriedWithCurrent = await doFetch(authStore.token)
    if (retriedWithCurrent.status !== 401)
      return retriedWithCurrent
  }

  const newToken = await authStore.refreshTokenNow(version)
  // Refresh checks ownership in the leader. Check again before retrying here.
  if (version !== authStore.sessionVersion)
    return response

  if (!newToken) {
    // The store clears the refresh token when the server rejects it. A remaining
    // refresh token means that the refresh failed for a reason that can pass.
    if (!authStore.refreshToken)
      await authStore.expireSession(version)
    return response
  }

  return await doFetch(newToken)
}

function isApiRequest(input: RequestInfo | URL): boolean {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL ? input.toString() : input.url

  return new URL(url, SERVER_URL).origin === new URL(SERVER_URL).origin
}
