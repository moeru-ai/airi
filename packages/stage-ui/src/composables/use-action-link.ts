import { isStageWeb, resolveAppLinkRoute } from '@proj-airi/stage-shared'
import { inject } from 'vue'
import { routerKey } from 'vue-router'

/**
 * Opens the action link of Cloud content, such as an announcement or an inbox message.
 *
 * Use when:
 * - A button opens a link that an operator wrote
 *
 * Expects:
 * - The link is an HTTPS URL. An app link, such as `https://airi.moeru.ai/settings/flux`, names an AIRI page
 *
 * Returns:
 * - `openActionLink(url)`. On the web app, an app link changes the page in the same tab, and the call returns `true`.
 *   Every other link opens a new browsing context, and the call returns `false`.
 *   On Desktop, the main process opens an app link in an AIRI window.
 */
export function useActionLink() {
  // Stories and tests can mount the components without a router. They then open every link in a new context.
  const router = inject(routerKey, null)

  function openActionLink(url: string): boolean {
    if (isStageWeb() && router) {
      const route = resolveAppLinkRoute(url, [window.location.origin])
      if (route) {
        void router.push(route)
        return true
      }
    }

    window.open(url, '_blank', 'noopener,noreferrer')
    return false
  }

  return { openActionLink }
}
