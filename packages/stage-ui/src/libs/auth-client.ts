import { DEFAULT_RESPONSE_TIMEOUT_MS, fetchWithResponseTimeout } from '@proj-airi/stage-shared/request-timeout'
import { usernameClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/vue'

import { getAuthSessionBackend } from './auth-backend'
import { SERVER_URL } from './server'
import { steamClient } from './steam-auth-client'

function getPersistedAuthToken(): string | null {
  return localStorage.getItem('auth/v1/token')
}

export const authClient = createAuthClient({
  baseURL: SERVER_URL,
  plugins: [steamClient(), usernameClient()],
  fetchOptions: {
    // Auth requests get the same response timeout as `authedFetch`. A call that passes its own
    // `customFetchImpl`, for example `authedFetch`, replaces this one.
    customFetchImpl: (input, init) => fetchWithResponseTimeout(globalThis.fetch, input, init, DEFAULT_RESPONSE_TIMEOUT_MS),
    // NOTICE: better-auth sets `credentials: "include"` by default.
    // Token-mode runtimes use Bearer authentication and omit cookies.
    // Cookie-mode Web BFF overrides credentials to `include` per request.
    credentials: 'omit',
    onRequest(context) {
      if (getAuthSessionBackend()?.mode === 'cookie')
        context.credentials = 'include'
    },
    auth: {
      type: 'Bearer',
      token: async () => {
        const backend = getAuthSessionBackend()
        if (backend)
          return backend.mode === 'cookie' ? '' : (await backend.getAccessToken()) ?? ''
        return getPersistedAuthToken() ?? ''
      },
    },
  },
})

/**
 * Gets the session with the specified access token, or with the same-origin
 * session cookie when running in cookie BFF mode.
 *
 * Returns null only when the server says that the credential is not authenticated.
 * Throws when the server cannot answer, for example on a network error, a 5xx, or a 429.
 */
export async function requestAuthSession(accessToken: string | null) {
  const isCookieMode = getAuthSessionBackend()?.mode === 'cookie'
  if (!accessToken && !isCookieMode)
    return null

  const { data, error } = await authClient.getSession({
    fetchOptions: isCookieMode
      ? {
          credentials: 'include',
          auth: { type: 'Bearer', token: '' },
        }
      : {
          credentials: 'omit',
          auth: {
            type: 'Bearer',
            token: accessToken ?? '',
          },
        },
  })
  // `/api/auth/get-session` answers JSON null with 200 for an unknown, expired, or banned token.
  // A 401 also rejects the token. Every other error status describes the server, not the token.
  if (error && error.status !== 401)
    throw new Error(`Session request failed: ${error.status} ${error.statusText}`)
  if (data !== null && (typeof data !== 'object' || !('user' in data) || !('session' in data)))
    throw new Error('Session request returned an unexpected payload')
  return data
}
