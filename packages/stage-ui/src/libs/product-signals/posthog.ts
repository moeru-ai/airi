import type { BeforeSendFn } from 'posthog-js'

import type { AnalyticsAdapter, AnalyticsAdapterOptions } from './client'

import posthog from 'posthog-js'

import { getAppDeployment, getAppDistribution, getStage, isStageTamagotchi, isUnhostedWebPage } from '@proj-airi/stage-shared'
import { ANALYTICS_APP_ORIGINS, ANALYTICS_SELF_HOSTED_ORIGIN } from '@proj-airi/stage-shared/analytics/app-origins'
import { DEFAULT_POSTHOG_CONFIG, POSTHOG_PROJECT_KEY, stripPosthogUrlQueries } from '@proj-airi/stage-shared/analytics/posthog'

import { analyticsAppName, analyticsSurface } from './surface'
import { reportAppLocation } from './utils/reported-location'

/** Gives the `before_send` chain of the running app. An installed app also hides the local page location. */
function beforeSend(): BeforeSendFn | BeforeSendFn[] {
  // A web page outside the hosted domains, for example a self-hosted or staging page, keeps its domain out of reports.
  const appOrigin = ANALYTICS_APP_ORIGINS[getStage()] ?? (isUnhostedWebPage() ? ANALYTICS_SELF_HOSTED_ORIGIN : undefined)
  if (!appOrigin)
    return stripPosthogUrlQueries

  // Rewrite installed-app locations before stripping fragments so hash routes (`file:///.../index.html#/settings`)
  // are mapped onto `appOrigin` before any residual query or hash is removed.
  return [(event) => {
    reportAppLocation(event.properties, appOrigin)
    reportAppLocation(event.$set, appOrigin)
    reportAppLocation(event.$set_once, appOrigin)
    return event
  }, stripPosthogUrlQueries]
}

/** PostHog super property carrying the sorted list of active feature flag keys on this client. */
export const ACTIVE_FEATURE_FLAGS_SUPER_PROPERTY = 'active_feature_flags'

/** Sends product events to PostHog under the current consent and identity state. */
export function createPosthogAdapter(options: AnalyticsAdapterOptions): AnalyticsAdapter {
  // reset() also clears super properties. Keep them here and register them again.
  const superProperties: Record<string, string | readonly string[] | undefined> = {
    app_client: analyticsAppName(),
    app_surface: analyticsSurface(),
    app_distribution: getAppDistribution(),
    app_deployment: getAppDeployment(),
  }

  function syncSuperProperties(): void {
    if (posthog.has_opted_out_capturing())
      return
    posthog.register(superProperties)
  }

  function restartIdentity(enabled: boolean): void {
    // reset() also clears the stored consent. Restore it after the reset.
    posthog.reset(true)
    if (enabled) {
      posthog.opt_in_capturing({ captureEventName: false })
      posthog.register(superProperties)
    }
    else {
      posthog.opt_out_capturing()
    }
  }

  posthog.init(POSTHOG_PROJECT_KEY, {
    ...DEFAULT_POSTHOG_CONFIG,
    before_send: beforeSend(),
    // Desktop companion sessions are measured by `app_loaded` and `companion_session_ended` in the main window;
    // multi-window hash-route `$pageview` events generate high-volume noise without meaningful page semantics.
    ...(isStageTamagotchi() && { capture_pageview: false }),
    opt_out_capturing_by_default: !options.enabled,
  })
  // A stored consent can disagree with the app setting. The app setting wins.
  if (options.enabled && posthog.has_opted_out_capturing())
    posthog.opt_in_capturing({ captureEventName: false })
  else if (!options.enabled && !posthog.has_opted_out_capturing())
    posthog.opt_out_capturing()
  // Clear any persisted flag snapshot from a prior page load until the current run resolves flags.
  if (!posthog.has_opted_out_capturing())
    posthog.unregister(ACTIVE_FEATURE_FLAGS_SUPER_PROPERTY)
  syncSuperProperties()
  // The account is known before the provider loads. Identify it before the first product event.
  if (options.enabled && options.userId)
    posthog.identify(options.userId)

  return {
    capture(name, properties, captureOptions) {
      if (posthog.has_opted_out_capturing())
        return false
      posthog.capture(
        name,
        { ...properties },
        captureOptions?.beforeNavigation ? { send_instantly: true, transport: 'sendBeacon' } : undefined,
      )
      return true
    },
    getIdentityHeaders() {
      if (posthog.has_opted_out_capturing())
        return null
      const distinctId = posthog.get_distinct_id()
      if (!distinctId)
        return null
      const sessionId = posthog.get_session_id()
      return {
        'x-posthog-distinct-id': distinctId,
        ...(sessionId && { 'x-posthog-session-id': sessionId }),
      }
    },
    identify(userId) {
      if (!posthog.has_opted_out_capturing())
        posthog.identify(userId)
    },
    registerBuildInfo(buildInfo) {
      Object.assign(superProperties, {
        app_branch: buildInfo.branch,
        app_build_time: buildInfo.builtOn,
        app_commit: buildInfo.commit,
        app_version: buildInfo.version && buildInfo.version !== '0.0.0' ? buildInfo.version : 'dev',
      })
      syncSuperProperties()
    },
    registerFeatureFlags(flags) {
      if (flags === null) {
        delete superProperties[ACTIVE_FEATURE_FLAGS_SUPER_PROPERTY]
        if (!posthog.has_opted_out_capturing())
          posthog.unregister(ACTIVE_FEATURE_FLAGS_SUPER_PROPERTY)
        return
      }
      const normalized = [...new Set(flags)].sort()
      superProperties[ACTIVE_FEATURE_FLAGS_SUPER_PROPERTY] = normalized
      if (!posthog.has_opted_out_capturing())
        posthog.register({ [ACTIVE_FEATURE_FLAGS_SUPER_PROPERTY]: normalized })
    },
    resetIdentity() {
      // Logout gets a new device id, so two accounts in one browser stay apart.
      restartIdentity(!posthog.has_opted_out_capturing())
    },
    setCaptureEnabled(enabled) {
      if (enabled === !posthog.has_opted_out_capturing())
        return enabled
      // A consent change starts a new device identity.
      restartIdentity(enabled)
      return enabled
    },
  }
}
