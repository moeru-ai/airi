import { authedFetch } from '../libs/auth-fetch'
import { getCloudUrl } from '../libs/server'

/** Uses the Cloud origin and shared auth transport. Only same-origin paths can receive credentials. */
export function useCloudFetch() {
  const baseUrl = new URL(getCloudUrl())
  const basePath = baseUrl.pathname.replace(/\/+$/, '')

  return (path: string, init?: RequestInit): Promise<Response> => {
    const resolved = new URL(path, baseUrl)
    if (resolved.origin !== baseUrl.origin || resolved.username || resolved.password)
      throw new Error('Cloud requests must use the configured Cloud origin')

    const url = basePath && resolved.pathname !== basePath && !resolved.pathname.startsWith(`${basePath}/`)
      ? new URL(`${basePath}${resolved.pathname}${resolved.search}${resolved.hash}`, baseUrl.origin)
      : resolved

    return authedFetch(url, init)
  }
}
