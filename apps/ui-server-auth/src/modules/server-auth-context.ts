import { SERVER_URL } from '@proj-airi/stage-ui/libs/server'

import { isLoopbackUrl } from './loopback'

export interface ServerAuthBootstrapContext {
  apiServerUrl: string
  currentUrl: string
  oidcCallback?: {
    code: string
    error: string
    errorDescription: string
    state: string
  }
}

const SCRIPT_ID = 'airi-server-auth-context'
const API_SERVER_URL_QUERY_PARAM = 'api_server_url'

const TRUSTED_STANDALONE_API_SERVER_ORIGINS = [
  'https://api.airi.build',
  'https://api-dev.airi.build',
  'https://airi-server-next.up.railway.app',
]

const TRUSTED_HTTPS_API_SERVER_HOSTS = new Map(
  TRUSTED_STANDALONE_API_SERVER_ORIGINS.map((origin) => {
    const url = new URL(origin)
    return [url.hostname, origin]
  }),
)

let cachedContext: ServerAuthBootstrapContext | null | undefined

/**
 * Only the configured web app can receive the setup link. A callback can rule it out but cannot select a destination.
 * Without a matching app, the user can still choose what to sync in account settings.
 */
export function resolveSyncSetupUrl(currentUrl: string, apiServerUrl: string, webAppUrl: string): string | undefined {
  if (!URL.canParse(webAppUrl) || new URL(apiServerUrl).origin !== new URL(SERVER_URL).origin)
    return

  const webApp = new URL(webAppUrl)
  if (webApp.protocol !== 'https:' && !isLoopbackUrl(webApp))
    return

  const params = new URL(currentUrl).searchParams
  const callbacks = params.getAll('redirect_uri')
  if (callbacks.length === 0) {
    if (params.has('client_id') || params.has('bff') || params.has('redirect'))
      return
  }
  else if (callbacks.length !== 1 || !URL.canParse(callbacks[0]) || new URL(callbacks[0]).origin !== webApp.origin) {
    return
  }
  return new URL('/auth/sync', webApp.origin).href
}

export function getServerAuthBootstrapContext(): ServerAuthBootstrapContext | null {
  if (cachedContext !== undefined)
    return cachedContext

  const element = document.getElementById(SCRIPT_ID)
  if (!element) {
    cachedContext = resolveStandaloneServerAuthContext(window.location.href, SERVER_URL)
    return cachedContext
  }

  try {
    const parsed = JSON.parse(element.textContent ?? '') as Partial<ServerAuthBootstrapContext>
    cachedContext = {
      apiServerUrl: parsed.apiServerUrl ?? SERVER_URL,
      currentUrl: parsed.currentUrl ?? window.location.href,
      oidcCallback: parsed.oidcCallback,
    }
    return cachedContext
  }
  catch {
    cachedContext = resolveStandaloneServerAuthContext(window.location.href, SERVER_URL)
    return cachedContext
  }
}

/**
 * Resolves API-server context carried by server redirects into static auth UI.
 *
 * Use when:
 * - The standalone auth UI serves more than one AIRI environment from the same
 *   Pages deployment, such as production `accounts.airi.build` handling server-dev
 *   OIDC redirects.
 *
 * Expects:
 * - The server-owned `/auth/*` redirect sets `api_server_url`.
 * - Only known AIRI API origins and localhost development origins are accepted.
 *
 * Returns:
 * - A bootstrap context using the trusted API origin, or null when no trusted
 *   override is present.
 */
export function resolveStandaloneServerAuthContext(currentUrl: string, fallbackApiServerUrl: string): ServerAuthBootstrapContext | null {
  const url = new URL(currentUrl)
  const apiServerUrl = normalizeTrustedApiServerUrl(
    url.searchParams.get(API_SERVER_URL_QUERY_PARAM),
  )

  if (!apiServerUrl)
    return null

  return {
    apiServerUrl: apiServerUrl ?? fallbackApiServerUrl,
    currentUrl,
  }
}

function normalizeTrustedApiServerUrl(value: string | null): string | null {
  if (!value)
    return null

  try {
    const url = new URL(value)
    const normalizedHttpsOrigin = TRUSTED_HTTPS_API_SERVER_HOSTS.get(url.hostname)
    if (normalizedHttpsOrigin)
      return normalizedHttpsOrigin

    const origin = url.origin

    if (TRUSTED_STANDALONE_API_SERVER_ORIGINS.includes(origin))
      return origin

    if (isLoopbackUrl(url))
      return origin

    return null
  }
  catch {
    return null
  }
}
