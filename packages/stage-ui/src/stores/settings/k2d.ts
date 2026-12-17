import type { K2DSettings, Overrides, Setting } from '@proj-airi/stage-ui-k2d/settings'

import { activeDisplayModelForSettings, useModelScopedLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { fields, resolveSettings } from '@proj-airi/stage-ui-k2d/settings'
import { defineStore } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

/** Keep the original scale key. The remaining controls store only model overrides. */
export const useSettingsK2D = defineStore('settings-k2d', () => {
  const zoom = useModelScopedLocalStorageManualReset('k2d', 'settings/k2d/zoom', 1, { flush: 'sync' })
  const saved = useModelScopedLocalStorageManualReset<Overrides>('k2d', 'settings/k2d/controls', {}, { flush: 'sync' })
  const pending = shallowRef<Overrides>()
  const current = computed(() => {
    const overrides: Overrides = {}
    for (const key of fields) {
      const value = key === 'zoom' ? zoom.value : saved.value?.[key]
      if (Number.isFinite(value))
        overrides[key] = value
    }
    return { ...overrides, ...pending.value }
  })

  watch(() => activeDisplayModelForSettings('k2d'), () => {
    pending.value = undefined
  }, { flush: 'sync' })

  function set(key: Setting, value: number, defaults: K2DSettings) {
    const owner = activeDisplayModelForSettings('k2d')
    if (!owner || !Number.isFinite(value))
      return
    const next = resolveSettings({ [key]: value })[key]
    if (!pending.value) {
      queueMicrotask(() => {
        if (!pending.value || owner !== activeDisplayModelForSettings('k2d'))
          return
        const { zoom: scale, ...overrides } = current.value
        pending.value = undefined
        if (scale !== undefined && scale !== zoom.value)
          zoom.value = scale
        for (const field of fields) {
          if (field !== 'zoom' && (overrides[field] === defaults[field] || overrides[field] === undefined))
            delete overrides[field]
        }
        saved.value = overrides
      })
    }
    pending.value = { ...pending.value, [key]: next }
  }

  function resetState() {
    pending.value = undefined
    zoom.reset()
    saved.reset()
  }

  return { zoom, current, set, resetState }
})
