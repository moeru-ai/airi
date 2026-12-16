import type { OAuthProvider } from '@proj-airi/stage-ui/libs/auth'

import { getAuthClient } from './auth-client'
import { extractAuthError } from './auth-fetch'
import { buildAuthUiPath } from './auth-ui-base'
import { isLoopbackUrl } from './loopback'

const SOCIAL_SIGN_IN_REQUEST_TIMEOUT_MS = 15_000

const TRUSTED_ADMIN_REDIRECT_ORIGINS = [
  'https://admin.airi.build',
  'https://server-dev.airi-server-admin.pages.dev',
]

export interface ServerSignInContext {
  callbackURL: string
  requestedProvider: string | null
}

export interface SocialSignInRedirectParams {
  apiServerUrl: string
  provider: OAuthProvider
  callbackURL: string
  fetchImpl?: typeof fetch
  /**
   * Maximum wait for provider discovery before the UI restores sign-in controls.
   * @default 15_000
   */
  timeoutMs?: number
}

/** Identifies a provider discovery timeout without exposing its internal message to the UI. */
export class SocialSignInTimeoutError extends Error {
  /** Creates the stable timeout error handled by the localized sign-in page. */
  constructor() {
    super('Provider sign-in request timed out')
    this.name = 'SocialSignInTimeoutError'
  }
}

export function createServerSignInContext(currentUrl: string, apiServerUrl: string): ServerSignInContext {
  const url = new URL(currentUrl)
  const oidcParams = new URLSearchParams(url.searchParams)
  const requestedProvider = oidcParams.get('provider')
  const redirect = oidcParams.get('redirect')

  oidcParams.delete('provider')
  oidcParams.delete('redirect')
  oidcParams.delete('prompt')
  oidcParams.delete('api_server_url')

  // BFF cookie-session handoff: resume `/api/auth/bff/authorize` after login on accounts.airi.build.
  if (
    oidcParams.get('bff') === '1'
    && oidcParams.has('redirect_uri')
    && oidcParams.has('code_challenge')
    && oidcParams.has('state')
  ) {
    oidcParams.delete('bff')
    const authorizeUrl = new URL('/api/auth/bff/authorize', apiServerUrl)
    authorizeUrl.search = oidcParams.toString()
    return {
      callbackURL: authorizeUrl.toString(),
      requestedProvider,
    }
  }

  // NOTICE:
  // Only synthesize an OIDC authorize callback when the page query genuinely
  // looks like an OIDC handoff. Without this guard, a stray `?token=...` —
  // e.g. the 24-char password-reset token better-auth appends when it
  // redirects through redirectTo (better-auth/dist/api/routes/password.mjs L65, L118)
  // back into /auth/sign-in — would synthesize
  // `/api/auth/oauth2/authorize?token=...` as the callback. The OIDC zod
  // schema then rejects it for missing client_id / response_type
  // (oauth-provider/dist/index.mjs L2808-2826) and the user sees a
  // VALIDATION_ERROR instead of the sign-in form.
  // Removal condition: redirectTo origins are exhaustively scoped so reset /
  // verification redirects can never land on /auth/sign-in carrying a `token`.
  if (!oidcParams.has('client_id') || !oidcParams.has('response_type')) {
    return {
      callbackURL: normalizeStandaloneRedirect(url, redirect) ?? '/',
      requestedProvider,
    }
  }

  const authorizeUrl = new URL('/api/auth/oauth2/authorize', apiServerUrl)
  authorizeUrl.search = oidcParams.toString()

  return {
    callbackURL: authorizeUrl.toString(),
    requestedProvider,
  }
}

function normalizeStandaloneRedirect(currentUrl: URL, redirect: string | null): string | null {
  if (!redirect)
    return null

  const trustedAdminRedirect = normalizeTrustedAdminRedirect(redirect)
  if (trustedAdminRedirect)
    return trustedAdminRedirect

  if (!redirect.startsWith('/') || redirect.startsWith('//'))
    return null

  if (redirect.startsWith('/admin'))
    return `${currentUrl.origin}${redirect}`

  return `${currentUrl.origin}${buildAuthUiPath(redirect)}`
}

function normalizeTrustedAdminRedirect(redirect: string): string | null {
  try {
    const url = new URL(redirect)
    if (TRUSTED_ADMIN_REDIRECT_ORIGINS.includes(url.origin))
      return url.toString()

    if (isLoopbackUrl(url))
      return url.toString()

    return null
  }
  catch {
    return null
  }
}

export async function requestSocialSignInRedirect(params: SocialSignInRedirectParams): Promise<string> {
  const requestController = new AbortController()
  const client = getAuthClient({
    apiServerUrl: params.apiServerUrl,
    fetchImpl: params.fetchImpl,
    requestSignal: requestController.signal,
  })

  // Steam is OpenID 2.0, not OAuth2 — the server steam plugin exposes
  // `/sign-in/steam`, surfaced here as the typed `signIn.steam` action.
  // Other providers use the standard `/sign-in/social`.
  const request = params.provider === 'steam'
    ? client.signIn.steam({ callbackURL: params.callbackURL, disableRedirect: true })
    : client.signIn.social({ provider: params.provider, callbackURL: params.callbackURL, disableRedirect: true })
  const result = await settleSocialSignInRequest(
    request,
    params.timeoutMs ?? SOCIAL_SIGN_IN_REQUEST_TIMEOUT_MS,
    requestController,
  )

  const url = result.data?.url
  if (typeof url === 'string')
    return url

  throw new Error(extractAuthError(result.data ?? result.error) ?? 'Unexpected response')
}

/**
 * Bounds and cancels provider discovery so a timed-out request cannot apply a
 * stale OAuth state cookie after the user starts another sign-in attempt.
 */
async function settleSocialSignInRequest<T>(
  request: Promise<T>,
  timeoutMs: number,
  requestController: AbortController,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new SocialSignInTimeoutError())
          requestController.abort()
        }, timeoutMs)
      }),
    ])
  }
  finally {
    if (timeoutId)
      clearTimeout(timeoutId)
  }
}
