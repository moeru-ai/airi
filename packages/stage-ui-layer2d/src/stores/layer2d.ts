import { useModelScopedLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { defineStore } from 'pinia'

export const layer2dControlConfig = {
  x: { min: -3000, max: 3000, step: 1, default: 0 },
  y: { min: -3000, max: 3000, step: 1, default: 0 },
  scale: { min: 0.1, max: 3, step: 0.01, default: 1 },
} as const

export const useLayer2D = defineStore('layer2d', () => {
  /** Offset from the center of the stage, in CSS pixels. Positive is right and down. */
  const position = useModelScopedLocalStorageManualReset('layer2d', 'settings/layer2d/position', {
    x: layer2dControlConfig.x.default,
    y: layer2dControlConfig.y.default,
  })
  /** At 1 the model fits the stage. */
  const scale = useModelScopedLocalStorageManualReset('layer2d', 'settings/layer2d/scale', layer2dControlConfig.scale.default)
  const view = useModelScopedLocalStorageManualReset('layer2d', 'settings/layer2d/view', 'bust')
  const idleEnabled = useModelScopedLocalStorageManualReset('layer2d', 'settings/layer2d/idle-enabled', true)

  /** Views of the model, kept for a settings window that has no scene. */
  const availableViews = useModelScopedLocalStorageManualReset<string[]>('layer2d', 'settings/layer2d/available-views', () => ['bust', 'full'])

  function resetState() {
    position.reset()
    scale.reset()
    view.reset()
    idleEnabled.reset()
    availableViews.reset()
  }

  return {
    position,
    scale,
    view,
    idleEnabled,
    availableViews,
    resetState,
  }
})
