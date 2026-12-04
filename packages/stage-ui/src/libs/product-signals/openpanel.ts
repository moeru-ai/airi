import type { InferOutput } from 'valibot'

import type { AnalyticsAdapter, AnalyticsAdapterOptions } from './client'

import { OpenPanel } from '@openpanel/web'
import { getStage } from '@proj-airi/stage-shared'
import { ANALYTICS_APP_ORIGINS } from '@proj-airi/stage-shared/analytics/app-origins'
import { OPENPANEL_CONFIG } from '@proj-airi/stage-shared/analytics/openpanel'
import { nullable, object, parse, string } from 'valibot'

import { analyticsAppName, analyticsSurface } from './surface'
import { reportedLocation } from './utils/reported-location'

/**
 * The anonymous device that every window of this browser profile reports as `__deviceId`.
 *
 * `profileId` is the account that the device belongs to. Null means that no account used it yet.
 * A device never serves two accounts, so a logout or an account change replaces the record.
 */
const deviceRecordSchema = object({
  id: string(),
  profileId: nullable(string()),
})

type DeviceRecord = InferOutput<typeof deviceRecordSchema>

const deviceStorageKey = 'airi:openpanel-device'

/**
 * Reads and writes the device record in `localStorage`, which all windows and restarts share.
 *
 * Each window reads the record again for every event. A window therefore follows a replacement
 * that another window wrote, without an event channel between the windows.
 * When storage does not work, the record lives in memory for this window only.
 */
function createDeviceStore() {
  let memory: DeviceRecord | undefined
  let storageWorks = true

  function save(record: DeviceRecord): DeviceRecord {
    memory = record
    try {
      localStorage.setItem(deviceStorageKey, JSON.stringify(record))
    }
    catch {
      storageWorks = false
    }
    return record
  }

  function read(): DeviceRecord | undefined {
    if (!storageWorks)
      return memory
    try {
      const stored = localStorage.getItem(deviceStorageKey)
      return stored ? parse(deviceRecordSchema, JSON.parse(stored)) : undefined
    }
    catch {
      // An unreadable or malformed record counts as missing. `current` writes a new one.
      return undefined
    }
  }

  return {
    /** Returns the shared record. Creates an anonymous one when none exists. */
    current(): DeviceRecord {
      return read() ?? save({ id: crypto.randomUUID(), profileId: null })
    },
    /** Starts a new device for `profileId`. Events after this call cannot join the old device. */
    replace(profileId: string | null): DeviceRecord {
      return save({ id: crypto.randomUUID(), profileId })
    },
    save,
    clear(): void {
      memory = undefined
      try {
        localStorage.removeItem(deviceStorageKey)
      }
      catch {
        storageWorks = false
      }
    },
  }
}

/** Sends product events to OpenPanel under the current consent and identity state. */
export function createOpenpanelAdapter(options: AnalyticsAdapterOptions): AnalyticsAdapter {
  let enabled = options.enabled
  /** Account that this window identified. A logout replaces the device only while it still belongs to this account. */
  let profileId: string | null = null
  const appOrigin = ANALYTICS_APP_ORIGINS[getStage()]
  const device = createDeviceStore()
  const panel = new OpenPanel({
    ...OPENPANEL_CONFIG,
    // Consent must drop events. The SDK's disabled option queues them instead.
    filter(payload) {
      if (!enabled)
        return false
      if (payload.type === 'track') {
        // The SDK derives a device from the request when this field is absent. That device
        // survives a logout and can link two accounts in one browser.
        payload.payload.properties = { ...payload.payload.properties, __deviceId: device.current().id }
        // OAuth codes and other query values must not enter analytics.
        const { __path: path, __referrer: referrer } = payload.payload.properties
        if (typeof path === 'string')
          payload.payload.properties.__path = reportedLocation(path, appOrigin)
        // The referrer of an installed app is another page of the same app.
        if (typeof referrer === 'string')
          payload.payload.properties.__referrer = appOrigin ? '' : reportedLocation(referrer)
      }
      return true
    },
    trackScreenViews: true,
    trackOutgoingLinks: false,
    trackAttributes: false,
  })
  panel.setGlobalProperties({
    app_client: analyticsAppName(),
    app_surface: analyticsSurface(),
  })

  function identify(userId: string): void {
    if (!enabled)
      return

    const current = device.current()
    if (current.profileId === null) {
      // The anonymous events of this device came before the sign-in of this account.
      device.save({ id: current.id, profileId: userId })
    }
    else if (current.profileId !== userId) {
      // Another account used this device, and no logout came between the two accounts.
      panel.clear()
      device.replace(userId)
    }
    profileId = userId
    panel.identify({ profileId: userId })
  }

  // The SDK sends its first screen view from a timer. These calls run before that timer.
  if (options.userId) {
    identify(options.userId)
  }
  else if (enabled && device.current().profileId !== null) {
    // The start is anonymous, but the device still belongs to an account. For example, the session
    // expired while the app was closed. Anonymous events must not join that account's device.
    device.replace(null)
  }

  return {
    capture(name, properties) {
      if (!enabled)
        return false

      // The SDK uses fetch keepalive for normal events, including navigation.
      void panel.track(name, { ...properties }).catch(() => console.warn('[analytics] Product event delivery failed'))
      return true
    },
    getIdentityHeaders() {
      if (!enabled)
        return null
      return { 'x-openpanel-device-id': device.current().id }
    },
    identify,
    registerBuildInfo(buildInfo) {
      panel.setGlobalProperties({
        app_branch: buildInfo.branch,
        app_build_time: buildInfo.builtOn,
        app_commit: buildInfo.commit,
        app_version: buildInfo.version && buildInfo.version !== '0.0.0' ? buildInfo.version : 'dev',
      })
    },
    resetIdentity() {
      const loggedOut = profileId
      profileId = null
      panel.clear()
      if (!enabled || loggedOut === null)
        return
      // Each window runs this on the same logout. The first one replaces the device.
      // The others then read a record of another owner and keep it.
      if (device.current().profileId === loggedOut)
        device.replace(null)
    },
    setCaptureEnabled(value) {
      enabled = value
      if (!value) {
        panel.clear()
        profileId = null
        device.clear()
      }
      return enabled
    },
  }
}
