import type { CatchlightIdleMode } from '../utils/catchlight-idle'

import { useModelScopedSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

export const catchlightControlConfig = {
  x: { min: -3000, max: 3000, step: 1, default: 0 },
  y: { min: -3000, max: 3000, step: 1, default: 0 },
  scale: { min: 0.1, max: 3, step: 0.01, default: 1 },
} as const

export const useCatchlight = defineStore('catchlight', () => {
  /** Offset from the center of the stage, in CSS pixels. Positive is right and down. */
  const position = useModelScopedSetting('catchlight', 'catchlight.position', {
    x: catchlightControlConfig.x.default,
    y: catchlightControlConfig.y.default,
  })
  /** At 1 the model fits the stage. */
  const scale = useModelScopedSetting('catchlight', 'catchlight.scale', catchlightControlConfig.scale.default)
  const idleMode = useModelScopedSetting<CatchlightIdleMode>('catchlight', 'catchlight.idle-mode', 'random')
  const idleClip = useModelScopedSetting('catchlight', 'catchlight.idle-clip', '')

  /** Clips of the model, kept for a settings window that has no scene. */
  const availableClips = useModelScopedSetting<string[]>('catchlight', 'catchlight.available-clips', () => [])

  function resetState() {
    position.reset()
    scale.reset()
    idleMode.reset()
    idleClip.reset()
    availableClips.reset()
  }

  return {
    position,
    scale,
    idleMode,
    idleClip,
    availableClips,
    resetState,
  }
})
