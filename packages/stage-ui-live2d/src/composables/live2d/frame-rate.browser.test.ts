import { deleteDeviceSetting, getDeviceSettingValue } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia } from 'pinia'
import { expect, it } from 'vitest'
import { nextTick } from 'vue'

import { useSettingsLive2d } from './live2d'

it('defaults and resets to 60 FPS and persists the unlimited and 30 FPS options', async () => {
  const key = 'live2d.max-fps'
  deleteDeviceSetting(key)
  const pinia = createPinia()
  const settings = useSettingsLive2d(pinia)

  try {
    expect(settings.live2dMaxFps).toBe(60)
    for (const fps of [0, 30]) {
      settings.live2dMaxFps = fps
      await nextTick()
      expect(getDeviceSettingValue(key)).toBe(fps)
    }

    settings.resetState()
    await nextTick()
    expect(settings.live2dMaxFps).toBe(60)
    expect(getDeviceSettingValue(key)).toBe(60)
  }
  finally {
    disposePinia(pinia)
    deleteDeviceSetting(key)
  }
})
