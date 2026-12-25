/**
 * App links are plain HTTPS links on the AIRI web host that open a page inside AIRI.
 *
 * One link works everywhere. An announcement, an inbox message, or an email can carry it. The web app opens the page
 * in the same tab. The desktop app opens the page in its own window. Any other client opens the web page.
 */

/** The host of the public AIRI web app. App links point at it. */
export const APP_LINK_HOST = 'airi.moeru.ai'

/**
 * The path prefixes that open inside AIRI. A path must equal a prefix or start with the prefix and a `/`.
 *
 * Only pages that the web app and the desktop app both have can be here. The settings pages come from
 * `@proj-airi/stage-pages`, so both apps have them. Other paths on the host, such as `/docs`, stay web pages.
 */
export const APP_LINK_PATH_PREFIXES: readonly string[] = ['/settings']

/**
 * Finds the in-app route of an app link.
 *
 * Use when:
 * - A client opens a link from Cloud content, such as the action of an announcement or an inbox message
 *
 * Expects:
 * - `extraOrigins` lists other origins that serve the same web app, for example the origin of the current page
 *
 * Returns:
 * - The route with its query and hash, for example `/settings/flux?tab=plans`
 * - `undefined` for a malformed URL, another host, a non-HTTPS URL from the AIRI host, or a path outside the prefixes
 *
 * @example
 * resolveAppLinkRoute('https://airi.moeru.ai/settings/flux')
 * // => '/settings/flux'
 * resolveAppLinkRoute('https://airi.moeru.ai/docs/')
 * // => undefined
 */
export function resolveAppLinkRoute(url: string, extraOrigins: readonly string[] = []): string | undefined {
  if (!URL.canParse(url))
    return undefined

  const parsed = new URL(url)
  const isAppHost = parsed.protocol === 'https:' && parsed.host === APP_LINK_HOST
  if (!isAppHost && !extraOrigins.includes(parsed.origin))
    return undefined

  const inApp = APP_LINK_PATH_PREFIXES.some(prefix => parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`))
  if (!inApp)
    return undefined

  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}
