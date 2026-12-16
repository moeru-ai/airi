export const SERVER_AUTH_UI_BASE_PATH = '/auth'
export const AUTH_UI_PUBLIC_URL_QUERY_PARAM = 'api_server_url'
export const DEFAULT_AUTH_UI_URL = 'https://accounts.airi.build/ui'
export const SERVER_DEV_PUBLIC_URL = 'https://api-dev.airi.build'
export const SERVER_DEV_AUTH_UI_URL = 'https://server-dev.airi-server-auth.pages.dev/ui'

/** Builds a route URL below the configured standalone Auth UI base. */
export function buildAuthUiUrl(authUiUrl: string, path: string, search = ''): string {
  const target = new URL(authUiUrl)
  const basePath = target.pathname.replace(/\/+$/, '')
  const routePath = path.startsWith('/') ? path : `/${path}`
  target.pathname = `${basePath}${routePath}`
  target.search = search
  target.hash = ''
  return target.toString()
}

/** Resolves environment-specific Auth UI hosting without changing other URLs. */
export function resolveAuthUiUrl(authUiUrl: string, apiServerUrl: string): string {
  try {
    const authUi = new URL(authUiUrl)
    const defaultAuthUi = new URL(DEFAULT_AUTH_UI_URL)
    const apiServer = new URL(apiServerUrl)
    const authUiBase = `${authUi.origin}${authUi.pathname.replace(/\/+$/, '')}`
    const defaultAuthUiBase = `${defaultAuthUi.origin}${defaultAuthUi.pathname.replace(/\/+$/, '')}`
    if (authUiBase === defaultAuthUiBase && apiServer.origin === SERVER_DEV_PUBLIC_URL)
      return SERVER_DEV_AUTH_UI_URL
  }
  catch {
    return authUiUrl
  }
  return authUiUrl
}

/** Maps a public `/auth/*` request to its standalone Auth UI URL. */
export function buildAuthUiRedirectUrl(authUiUrl: string, requestUrl: string, apiServerUrl?: string): string {
  const request = new URL(requestUrl)
  const suffix = request.pathname === SERVER_AUTH_UI_BASE_PATH
    ? '/'
    : request.pathname.slice(SERVER_AUTH_UI_BASE_PATH.length) || '/'
  const resolvedAuthUiUrl = apiServerUrl ? resolveAuthUiUrl(authUiUrl, apiServerUrl) : authUiUrl
  const target = new URL(buildAuthUiUrl(resolvedAuthUiUrl, suffix, request.search))
  if (apiServerUrl)
    target.searchParams.set(AUTH_UI_PUBLIC_URL_QUERY_PARAM, new URL(apiServerUrl).origin)
  return target.toString()
}
