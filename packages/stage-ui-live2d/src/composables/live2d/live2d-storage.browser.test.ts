import { getProfileSettingValue, modelScopedSettingKey, removeDisplayModelSettings, setActiveDisplayModelForSettings, setProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia } from 'pinia'
import { expect, it } from 'vitest'
import { nextTick } from 'vue'

import { useSettingsLive2d } from './live2d'

it('receives profile changes and restores the mapping choice for each model', async () => {
  const modelA = 'input-mapping-storage-model-a'
  const modelB = 'input-mapping-storage-model-b'
  const keyA = modelScopedSettingKey(modelA, 'live2d.input-mapping-mode')
  const keyB = modelScopedSettingKey(modelB, 'live2d.input-mapping-mode')
  const pinia = createPinia()
  const settings = useSettingsLive2d(pinia)

  try {
    setActiveDisplayModelForSettings('live2d', modelA)
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('default')

    setProfileSettingValue(keyA, 'model')
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('model')

    setActiveDisplayModelForSettings('live2d', modelB)
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('default')

    setProfileSettingValue(keyB, 'model')
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('model')

    setProfileSettingValue(keyA, 'default')
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('model')

    setActiveDisplayModelForSettings('live2d', modelA)
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('default')

    setActiveDisplayModelForSettings('live2d', modelB)
    await nextTick()
    expect(settings.live2dInputMappingMode).toBe('model')
    settings.live2dInputMappingMode = 'default'
    await nextTick()
    expect(getProfileSettingValue(keyB)).toBe('default')
  }
  finally {
    setActiveDisplayModelForSettings('live2d', '')
    await nextTick()
    removeDisplayModelSettings(modelA)
    removeDisplayModelSettings(modelB)
    disposePinia(pinia)
  }
})
