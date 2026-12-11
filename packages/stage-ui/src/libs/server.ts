function resolveSameOriginBase(): string | null {
  if (typeof window === 'undefined')
    return null
  const protocol = window.location?.protocol
  const origin = window.location?.origin
  if ((protocol === 'http:' || protocol === 'https:') && origin && origin !== 'null' && URL.canParse(origin))
    return origin
  return null
}

/** True when the current build uses the same-origin Web BFF cookie session. */
export const IS_WEB_BFF_AUTH = import.meta.env.VITE_AUTH_MODE === 'bff'

const bffOrigin = IS_WEB_BFF_AUTH ? resolveSameOriginBase() : null

export const SERVER_URL = bffOrigin ?? (import.meta.env.VITE_SERVER_URL || 'https://api.airi.build')

/** Resolves the Cloud API base URL, routing through the same-origin `/cloud` proxy in Web BFF mode. */
export function getCloudUrl(): string {
  if (IS_WEB_BFF_AUTH) {
    const origin = resolveSameOriginBase()
    if (origin)
      return `${origin}/cloud`
  }
  return import.meta.env.VITE_CLOUD_URL || 'https://cloud.airi.build'
}
