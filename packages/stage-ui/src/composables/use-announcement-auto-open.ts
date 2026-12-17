import type { MaybeRefOrGetter } from 'vue'

import { computed, toValue, watch } from 'vue'

import { useAuthStore } from '../stores/auth'
import { useOnboardingStore } from '../stores/onboarding'
import { useStartupResourcesStore } from '../stores/startup-resources'

export interface AnnouncementAutoOpenGateOptions {
  /** Caller-owned suppression such as open sibling menus or non-stage routes. */
  suppress?: MaybeRefOrGetter<boolean>
  /**
   * Wait until startup auth session restore settles before auto-opening.
   * Useful on hosts without `StartupOverlay` (such as desktop) so signed-in users
   * do not flash an auto-open announcement before Cloud read state loads.
   */
  waitForSessionRestore?: boolean
}

/**
 * Reports whether automatic announcement opening should stay paused while startup
 * or onboarding owns the user's attention.
 */
export function useAnnouncementAutoOpenSuppressed(options: AnnouncementAutoOpenGateOptions = {}) {
  const startup = useStartupResourcesStore()
  const onboarding = useOnboardingStore()
  const auth = useAuthStore()

  return computed(() =>
    Boolean(toValue(options.suppress))
    || startup.covering
    || onboarding.showingSetup
    || onboarding.needsOnboarding
    // Pause while a fresh sign-in token is still resolving its verified user session,
    // so onboarding clearing on `auth.token` never lets announcements auto-open as guest.
    || auth.isSessionVerified === false
    || (Boolean(auth.token) && !auth.isAuthenticated)
    || (options.waitForSessionRestore === true && auth.sessionRestored === false),
  )
}

/**
 * Invokes `onOpen` whenever an unread auto-open announcement is available and
 * auto-open is not suppressed by startup, onboarding, or caller UI state.
 */
export function useAnnouncementAutoOpen(
  candidateId: MaybeRefOrGetter<string | undefined>,
  onOpen: (id: string) => void | Promise<void>,
  options: AnnouncementAutoOpenGateOptions = {},
) {
  const suppressed = useAnnouncementAutoOpenSuppressed(options)

  watch([() => toValue(candidateId), suppressed], ([id, isSuppressed]) => {
    if (!id || isSuppressed)
      return
    void onOpen(id)
  }, { immediate: true })

  return { suppressed }
}
