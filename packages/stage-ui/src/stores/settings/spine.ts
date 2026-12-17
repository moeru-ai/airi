import { useDeviceSetting, useModelScopedSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'

export const useSettingsSpine = defineStore('settings-spine', () => {
  const spinePremultipliedAlpha = useModelScopedSetting<boolean>('spine', 'settings/spine/premultiplied-alpha', true)
  const spineDefaultMixDuration = useModelScopedSetting<number>('spine', 'settings/spine/default-mix', 0.2)
  const spineIdleAnimationEnabled = useModelScopedSetting<boolean>('spine', 'settings/spine/idle-enabled', true)
  const spineMaxFps = useDeviceSetting<number>('render/spine.max-fps', 0)
  const spineRenderScale = useDeviceSetting<number>('render/spine.render-scale', 1)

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
