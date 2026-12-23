import type { AnalyticsCaptureOptions } from './client'
import type { CompanionSessionTracker } from './companion-session'
import type { AnalyticsEvent, InferAnalyticsEventPayload } from './utils/dsl'

import { effectScope, watch } from 'vue'

import { useBuildInfo } from '../../composables/use-build-info'
import { useAuthStore } from '../../stores/auth'
import { useAiriCardStore } from '../../stores/modules/airi-card'
import { useSettingsAnalytics } from '../../stores/settings/analytics'
import {
  captureAnalyticsEvent,
  configureAnalyticsAdapter,
  disableAnalyticsCapture,
  enableAnalyticsCapture,
  getAnalyticsIdentityHeaders,
  holdAnalyticsForIdentity,
  identifyAnalyticsUser,
  isAnalyticsAvailableInBuild,
  registerAnalyticsBuildInfo,
  resetAnalyticsIdentity,
  resolveAnalyticsIdentity,
} from './client'
import { startCompanionSessionTracker } from './companion-session'
import { setErrorReportingEnabled, setErrorReportingUser } from './error-reporting'
import {
  analyticsSettingChangedEvent,
  appLoadedEvent,
  characterSwitchedEvent,
  companionSessionEndedEvent,
  firstMessageSentEvent,
} from './events/app'
import { analyticsSurface } from './surface'

export * from './client'
export * from './error-reporting'
export * from './events'
export * from './privacy-policy'
export * from './surface'
export type { AnalyticsEvent, InferAnalyticsEventPayload } from './utils/dsl'
export { defineEvent } from './utils/dsl'

type AnyAnalyticsEvent = AnalyticsEvent<object>

/** Minimal analytics boundary that product event modules can depend on. */
export interface AnalyticsRecorder {
  /** Emits one typed product event when capture is enabled. */
  emit: <Event extends AnyAnalyticsEvent>(event: Event, payload: InferAnalyticsEventPayload<Event>, options?: AnalyticsCaptureOptions) => boolean
  /** Emits the first-message event once for the current application lifetime. */
  recordFirstMessage: () => boolean
}

/**
 * Longest time that startup events wait for the session restore.
 * After it, the events go out under the identity known at that moment.
 */
const identityWaitMs = 10_000

/**
 * Owns analytics lifecycle state for one JavaScript runtime.
 *
 * This is not a Pinia store. The module singleton keeps lifecycle state out of
 * product stores while the configured adapter keeps provider SDK calls at the
 * transport boundary.
 *
 * Lifecycle:
 * - `connect` runs in every window. It applies consent and account changes to the providers.
 *   It holds the providers until the auth store restores the session, so the first events
 *   carry the restored account.
 * - `initialize` runs in a window that owns the app lifecycle. It calls `connect`, then reports
 *   the app start and the character changes.
 */
class Analytics implements AnalyticsRecorder {
  private appStartTime: number | null = null
  private companionTracker: CompanionSessionTracker | null = null
  private connected = false
  private firstMessageRecorded = false
  private initialized = false

  connect(): void {
    if (this.connected)
      return
    this.connected = true

    const buildInfo = useBuildInfo()
    const settingsAnalytics = useSettingsAnalytics()
    const authStore = useAuthStore()
    // Error reports follow the same switch and the same AIRI user as product events.
    setErrorReportingEnabled(settingsAnalytics.analyticsEnabled)

    holdAnalyticsForIdentity()
    if (settingsAnalytics.analyticsEnabled && enableAnalytics())
      registerAnalyticsBuildInfo(buildInfo)

    let identityResolved = false
    const currentAccount = () => authStore.isAuthenticated ? authStore.user?.id ?? null : null
    const applyIdentity = (userId: string | null, previousUserId: string | null) => {
      setErrorReportingUser(userId)
      if (!identityResolved) {
        identityResolved = true
        resolveAnalyticsIdentity(userId)
        return
      }
      // A logout, and a sign-in that replaces one account with another, both start a new device.
      // Two accounts in one browser then never share an analytics person.
      if (previousUserId)
        resetAnalyticsIdentity()
      if (userId)
        identifyAnalyticsUser(userId)
    }

    // The watchers live as long as the runtime. A caller in a component setup must not stop them on unmount.
    effectScope(true).run(() => {
      // Undefined means that the session restore has no answer yet.
      watch(() => authStore.sessionRestored ? currentAccount() : undefined, (userId, previousUserId) => {
        if (userId !== undefined)
          applyIdentity(userId, previousUserId ?? null)
      }, { immediate: true, flush: 'sync' })

      watch(() => settingsAnalytics.analyticsEnabled, (enabled, previousEnabled) => {
        setErrorReportingEnabled(enabled)
        // Each connected window sees this change. Only the lifecycle owner reports it.
        const reportChange = () => {
          if (!this.initialized)
            return
          this.emit(analyticsSettingChangedEvent, {
            setting_name: 'analytics_enabled',
            previous_value: previousEnabled,
            new_value: enabled,
            source: 'settings',
            app_surface: analyticsSurface(),
          })
        }

        if (!enabled) {
          if (previousEnabled)
            reportChange()
          this.companionTracker?.stop({ clearSnapshot: true })
          this.companionTracker = null
          disableAnalytics()
          return
        }

        if (!enableAnalytics())
          return

        if (!previousEnabled)
          reportChange()

        if (!previousEnabled && !this.firstMessageRecorded) {
          this.appStartTime = null
          this.firstMessageRecorded = true
        }

        if (this.initialized && !this.companionTracker)
          this.startCompanionTracker()

        registerAnalyticsBuildInfo(buildInfo)
        const userId = currentAccount()
        if (userId)
          identifyAnalyticsUser(userId)
      })
    })

    // A minimal window does not start the restore itself. The call is idempotent, so the
    // lifecycle owner and this call share one restore.
    void authStore.initialize().catch(() => {})
    setTimeout(() => {
      if (!identityResolved)
        applyIdentity(currentAccount(), null)
    }, identityWaitMs)
  }

  initialize(): void {
    if (this.initialized)
      return
    this.initialized = true

    this.appStartTime = Date.now()
    this.connect()

    const buildInfo = useBuildInfo()
    // The identity hold of `connect` queues this event until the account is known.
    this.emit(appLoadedEvent, {
      platform: analyticsSurface(),
      version: buildInfo.version,
    })

    if (useSettingsAnalytics().analyticsEnabled)
      this.startCompanionTracker()

    const cardStore = useAiriCardStore()
    watch(() => cardStore.activeCardId, (next, previous) => {
      if (!next || !previous || previous === next)
        return

      this.emit(characterSwitchedEvent, {
        from_character_id: previous,
        to_character_id: next,
      })
    })
  }

  private startCompanionTracker(): void {
    this.companionTracker?.stop()
    this.companionTracker = startCompanionSessionTracker({
      platform: analyticsSurface(),
      emit: (payload, options) => {
        this.emit(companionSessionEndedEvent, payload, options)
      },
    })
  }

  emit<Event extends AnyAnalyticsEvent>(event: Event, payload: InferAnalyticsEventPayload<Event>, options?: AnalyticsCaptureOptions): boolean {
    return captureAnalyticsEvent(event.name, payload, options)
  }

  recordFirstMessage(): boolean {
    if (this.firstMessageRecorded)
      return false

    const timeToFirstMessageMs = this.appStartTime === null
      ? null
      : Date.now() - this.appStartTime
    const captured = this.emit(firstMessageSentEvent, {
      time_to_first_message_ms: timeToFirstMessageMs,
      trigger_method: 'message_send',
      trigger_type: 'user_action',
    })
    if (captured)
      this.firstMessageRecorded = true

    return captured
  }
}

const analytics = new Analytics()

/** Returns the analytics singleton for this JavaScript runtime. */
export function getAnalytics(): AnalyticsRecorder & Pick<Analytics, 'initialize'> {
  return analytics
}

/** Enables capture through the configured analytics provider. */
export function enableAnalytics(): boolean {
  return enableAnalyticsCapture()
}

/** Disables capture through the configured analytics provider. */
export function disableAnalytics(): void {
  disableAnalyticsCapture()
}

/** Starts analytics lifecycle observers after Pinia is available. Use it in a window that owns the app lifecycle. */
export function initializeAnalytics(): void {
  analytics.initialize()
}

/**
 * Applies consent and account changes to analytics in a window that does not report the app lifecycle.
 * Without it, the events of such a window stay anonymous.
 */
export function connectAnalytics(): void {
  analytics.connect()
}

export { configureAnalyticsAdapter, getAnalyticsIdentityHeaders, isAnalyticsAvailableInBuild }
