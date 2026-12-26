import { defineDeviceSetting, useDeviceSetting, useModelScopedSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

// The settings that this module reads and writes.
defineDeviceSetting('spine', 'max-fps')
defineDeviceSetting('spine', 'render-scale')

export const useSettingsSpine = defineStore('settings-spine', () => {
  const spinePremultipliedAlpha = useModelScopedSetting<boolean>('spine', 'spine.premultiplied-alpha', true)
  const spineDefaultMixDuration = useModelScopedSetting<number>('spine', 'spine.default-mix', 0.2)
  const spineIdleAnimationEnabled = useModelScopedSetting<boolean>('spine', 'spine.idle-enabled', true)
  const spineMaxFps = useDeviceSetting<number>('spine.max-fps', 0)
  const spineRenderScale = useDeviceSetting<number>('spine.render-scale', 1)

  function resetState() {
    spinePremultipliedAlpha.reset()
    spineDefaultMixDuration.reset()
    spineIdleAnimationEnabled.reset()
    spineMaxFps.reset()
    spineRenderScale.reset()
  }

  return {
    spinePremultipliedAlpha,
    spineDefaultMixDuration,
    spineIdleAnimationEnabled,
    spineMaxFps,
    spineRenderScale,

    resetState,
  }
})
