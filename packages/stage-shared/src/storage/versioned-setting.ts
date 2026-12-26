import type { ManualResetRefReturn } from '@vueuse/core'
import type { MaybeRefOrGetter, Ref } from 'vue'

import type { SettingComposableOptions } from './settings-runtime'

import { ref, toValue, watch } from 'vue'

import { useDeviceSetting, useProfileSetting } from './settings-runtime'

export interface VersionedSettingEnvelope<T> {
  version?: string
  data?: T
}

export interface OnVersionedSettingMismatchKeep<T> { action: 'keep', data?: T }
export interface OnVersionedSettingMismatchReset<T> { action: 'reset', data?: T }
export type OnVersionedSettingMismatchAction<T> = OnVersionedSettingMismatchKeep<T> | OnVersionedSettingMismatchReset<T>

export interface VersionedSettingOptions<T> extends SettingComposableOptions<VersionedSettingEnvelope<T>> {
  defaultVersion?: string
  satisfiesVersionBy?: (beforeVersion: string, afterVersion: string) => boolean
  onVersionMismatch?: (value: VersionedSettingEnvelope<T>) => OnVersionedSettingMismatchAction<T>
}

function createVersionedSetting<T>(
  scope: 'profile' | 'device',
  key: MaybeRefOrGetter<string>,
  initialValue: MaybeRefOrGetter<T>,
  options?: VersionedSettingOptions<T>,
): ManualResetRefReturn<T> {
  const defaultVersion = options?.defaultVersion || '1.0.0'
  const readDefault = (): T => typeof initialValue === 'function'
    ? (initialValue as () => T)()
    : toValue(initialValue)

  const rawEnvelope = scope === 'profile'
    ? useProfileSetting<VersionedSettingEnvelope<T>>(key, () => ({ version: defaultVersion, data: readDefault() }), options)
    : useDeviceSetting<VersionedSettingEnvelope<T>>(key, () => ({ version: defaultVersion, data: readDefault() }), options)

  const unwrap = (envelope: VersionedSettingEnvelope<T> | undefined): T => {
    try {
      if (envelope && typeof envelope === 'object' && 'version' in envelope && envelope.version != null) {
        if (options?.satisfiesVersionBy && !options.satisfiesVersionBy(envelope.version, defaultVersion)) {
          if (options.onVersionMismatch) {
            const action = options.onVersionMismatch(envelope)
            if (action.action === 'reset') {
              const fallback = action.data ?? readDefault()
              rawEnvelope.value = { version: defaultVersion, data: fallback }
              return fallback
            }
            return (action.data ?? envelope.data) as T
          }
          const fallback = readDefault()
          rawEnvelope.value = { version: defaultVersion, data: fallback }
          return fallback
        }
        return envelope.data as T
      }
      const fallback = readDefault()
      rawEnvelope.value = { version: defaultVersion, data: fallback }
      return fallback
    }
    catch {
      const fallback = readDefault()
      rawEnvelope.value = { version: defaultVersion, data: fallback }
      return fallback
    }
  }

  const state = Object.assign(ref<T>(unwrap(rawEnvelope.value)) as Ref<T>, { reset: () => {} }) as ManualResetRefReturn<T>

  let syncingFromEnvelope = false
  let syncingToEnvelope = false

  state.reset = () => {
    const fresh = readDefault()
    syncingFromEnvelope = true
    try {
      state.value = fresh
    }
    finally {
      syncingFromEnvelope = false
    }
    syncingToEnvelope = true
    try {
      rawEnvelope.value = { version: defaultVersion, data: fresh }
    }
    finally {
      syncingToEnvelope = false
    }
  }

  watch(state, (value) => {
    if (syncingFromEnvelope)
      return
    syncingToEnvelope = true
    try {
      rawEnvelope.value = { version: defaultVersion, data: value }
    }
    finally {
      syncingToEnvelope = false
    }
  }, { deep: true, flush: 'sync' })

  watch(rawEnvelope, (envelope) => {
    if (syncingToEnvelope)
      return
    syncingFromEnvelope = true
    try {
      state.value = unwrap(envelope)
    }
    finally {
      syncingFromEnvelope = false
    }
  }, { deep: true, flush: 'sync' })

  return state
}

export function useVersionedProfileSetting<T>(
  key: MaybeRefOrGetter<string>,
  initialValue: MaybeRefOrGetter<T>,
  options?: VersionedSettingOptions<T>,
): ManualResetRefReturn<T> {
  return createVersionedSetting('profile', key, initialValue, options)
}

export function useVersionedDeviceSetting<T>(
  key: MaybeRefOrGetter<string>,
  initialValue: MaybeRefOrGetter<T>,
  options?: VersionedSettingOptions<T>,
): ManualResetRefReturn<T> {
  return createVersionedSetting('device', key, initialValue, options)
}
