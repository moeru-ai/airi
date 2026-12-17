import { deleteDeviceSetting, getDeviceSettingValue } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { expect, it } from 'vitest'
import { nextTick } from 'vue'

it('persists VRM frame limits without changing the model view', async () => {
  const key = 'render/three.max-fps'
  deleteDeviceSetting(key)
  const { useModelStore } = await import('@proj-airi/stage-ui-three')
  const pinia = createPinia()
  setActivePinia(pinia)

  try {
    const model = useModelStore()
    const offset = { ...model.modelOffset }
    expect(model.maxFps).toBe(0)

    for (const limit of [30, 60, 0]) {
      model.maxFps = limit
      await nextTick()
      expect(getDeviceSettingValue(key)).toBe(limit)
      expect(model.modelOffset).toEqual(offset)
    }
  }
  finally {
    disposePinia(pinia)
    deleteDeviceSetting(key)
  }
})
