import { defineDeviceSetting, useDeviceSetting, useModelScopedSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('tachie', 'render-scale')

/** Supported ranges and defaults for persisted Tachie appearance controls. */
export const tachieControlConfig = {
  x: { min: -3000, max: 3000, step: 1, default: 0 },
  y: { min: -3000, max: 3000, step: 1, default: 0 },
  scale: { min: 0.1, max: 3, step: 0.01, default: 1 },
  renderScale: { min: 0.5, max: 2, step: 0.25, default: 2 },
} as const

/**
 * Persisted appearance and viewport calibration for the Tachie renderer.
 */
export const useTachie = defineStore('tachie', () => {
  const position = useModelScopedSetting('tachie', 'tachie.position', {
    x: tachieControlConfig.x.default,
    y: tachieControlConfig.y.default,
  })
  const scale = useModelScopedSetting('tachie', 'tachie.scale', tachieControlConfig.scale.default)
  const renderScale = useDeviceSetting('tachie.render-scale', tachieControlConfig.renderScale.default)
  const shadowEnabled = useModelScopedSetting('tachie', 'tachie.shadow-enabled', true)

  function resetState() {
    position.reset()
    scale.reset()
    renderScale.reset()
    shadowEnabled.reset()
  }

  return {
    position,
    scale,
    renderScale,
    shadowEnabled,
    resetState,
  }
})
