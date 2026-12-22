import type { InferOutput } from 'valibot'

import type { FeatureFlag } from '../libs/feature-flags'

import { errorMessageFrom } from '@moeru/std'
import { isStageCapacitor, isStageTamagotchi } from '@proj-airi/stage-shared'
import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { parse } from 'valibot'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import { useCloudFetch } from '../composables/cloud'
import { useBuildInfo } from '../composables/use-build-info'
import { buildFeatureFlagsPath, collectActiveFeatureFlagKeys, featureFlagPreferencesSchema, featureFlagResponseSchema, featureFlagVariantPreferencesSchema, offeredFeatureFlags, resolveFeatureFlag, resolveFeatureFlagClientVersion, resolveFeatureVariant } from '../libs/feature-flags'
import { registerAnalyticsFeatureFlags } from '../libs/product-signals/client'
import { useAuthStore } from './auth'

// The settings that this module reads and writes.
defineDeviceSetting('telemetry', 'feature-flags')
defineDeviceSetting('telemetry', 'feature-flag-variants')

/** Owns device preferences and a non-persisted policy snapshot for the current account. */
export const useFeatureFlagsStore = defineStore('feature-flags', () => {
  const auth = useAuthStore()
  const cloudFetch = useCloudFetch()
  const buildInfo = useBuildInfo()
  const client = isStageTamagotchi()
    ? 'desktop'
    : isStageCapacitor()
      ? 'mobile'
      : 'web'
  const offered = offeredFeatureFlags(isStageTamagotchi())
  const preferences = useDeviceSetting<Record<string, boolean>>('telemetry.feature-flags', {}, {
    deserialize: raw => parse(featureFlagPreferencesSchema, typeof raw === 'string' ? JSON.parse(raw) : raw),
  })
  /** The variant that the user chose for each feature that has variants. It is a device choice. */
  const variantPreferences = useDeviceSetting<Record<string, string>>('telemetry.feature-flag-variants', {}, {
    deserialize: raw => parse(featureFlagVariantPreferencesSchema, typeof raw === 'string' ? JSON.parse(raw) : raw),
  })
  const policies = shallowRef<InferOutput<typeof featureFlagResponseSchema>['flags']>([])
  const policiesResolved = shallowRef(false)
  const loading = shallowRef(false)
  const error = shallowRef<string>()
  let requestVersion = 0
  let request: AbortController | undefined

  function preferenceKey(feature: FeatureFlag) {
    return JSON.stringify([feature.key, feature.availability === 'cloud' ? auth.user?.id : null])
  }

  function decision(feature: FeatureFlag) {
    return resolveFeatureFlag(feature, preferences.value[preferenceKey(feature)], policies.value.find(policy => policy.key === feature.key), Boolean(auth.user?.id && auth.hasCredentials))
  }

  /** The variant of a feature: the saved one while the feature still offers it, otherwise the first one. */
  function variantOf(key: string): string | undefined {
    return resolveFeatureVariant(offered.find(feature => feature.key === key), variantPreferences.value[key])
  }

  /** Saves the variant of a feature. A value that the feature does not offer changes nothing. */
  function setVariant(key: string, value: string | undefined) {
    const options = offered.find(feature => feature.key === key)?.variants?.options
    if (!value || !options?.some(option => option.value === value) || variantPreferences.value[key] === value)
      return
    variantPreferences.value = { ...variantPreferences.value, [key]: value }
  }

  const features = computed(() => offered.map(feature => ({
    ...feature,
    ...decision(feature),
    preference: preferences.value[preferenceKey(feature)],
    variant: variantOf(feature.key),
  })).filter(feature => feature.selectable))

  const activeFeatureFlags = computed(() =>
    collectActiveFeatureFlagKeys(offered, policies.value, feature => decision(feature).enabled),
  )

  function setPreference(key: string, value: boolean | undefined) {
    const feature = offered.find(feature => feature.key === key)
    if (!feature || !decision(feature).selectable)
      return
    const storageKey = preferenceKey(feature)
    if (preferences.value[storageKey] === value)
      return

    const next = { ...preferences.value }
    if (value === undefined)
      delete next[storageKey]
    else
      next[storageKey] = value
    preferences.value = next
  }

  /** Unknown features, and features that this app does not offer, stay disabled. */
  function isEnabled(key: string): boolean {
    const feature = offered.find(feature => feature.key === key)
    if (!feature)
      return false

    return decision(feature).enabled
  }

  async function refresh() {
    const version = ++requestVersion
    request?.abort()
    request = new AbortController()
    policies.value = []
    policiesResolved.value = false
    loading.value = true
    error.value = undefined
    try {
      const clientVersion = client === 'web'
        ? undefined
        : await resolveFeatureFlagClientVersion(buildInfo.version)
      if (version !== requestVersion)
        return
      const response = await cloudFetch(buildFeatureFlagsPath(client, clientVersion), {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
      })
      if (!response.ok)
        throw new Error(`Feature policy request failed (${response.status})`)
      const result = parse(featureFlagResponseSchema, await response.json())
      if (version === requestVersion) {
        policies.value = result.flags
        policiesResolved.value = true
      }
    }
    catch (cause) {
      if (version === requestVersion)
        error.value = errorMessageFrom(cause) ?? 'Feature policy request failed'
    }
    finally {
      if (version === requestVersion)
        loading.value = false
    }
  }

  watch([() => auth.sessionVersion, () => auth.user?.id, () => auth.hasCredentials], () => {
    requestVersion++
    request?.abort()
    policies.value = []
    policiesResolved.value = false
    error.value = undefined
  }, { flush: 'sync' })

  watch([policiesResolved, activeFeatureFlags], ([resolved, keys]) => {
    registerAnalyticsFeatureFlags(resolved ? keys : null)
  }, { immediate: true, flush: 'sync' })

  watch([() => auth.sessionVersion, () => auth.user?.id, () => auth.hasCredentials], () => {
    void refresh()
  }, { immediate: true })

  onScopeDispose(() => {
    requestVersion++
    request?.abort()
  })

  return { features, activeFeatureFlags, loading, error, setPreference, isEnabled, variantOf, setVariant, refresh }
})
