import { beforeEach, describe, expect, it } from 'vitest'

import {
  generateProfileId,
  getDeviceSettingValue,
  getProfileSettingValue,
  modelScopedSettingKey,
  parseLegacyLocalStorageValue,
  profileDatabaseName,
  removeDisplayModelSettings,
  resetClientStorageForTesting,
  resolveLegacyLocalStorageDescriptor,
  setActiveDisplayModelForSettings,
  useDeviceSetting,
  useModelScopedSetting,
  useProfileSetting,
} from './index'

describe('stage-shared client storage (unit)', () => {
  beforeEach(async () => {
    await resetClientStorageForTesting()
  })

  it('generates 12-character lowercase alphanumeric profile IDs', () => {
    const ids = new Set<string>()
    for (let i = 0; i < 100; i++) {
      const id = generateProfileId()
      expect(id).toMatch(/^[0-9a-z]{12}$/)
      expect(id).not.toBe('default')
      ids.add(id)
    }
    expect(ids.size).toBe(100)
    expect(profileDatabaseName('k7x9m2q4p8n1')).toBe('profile-k7x9m2q4p8n1')
  })

  it('resolves static and dynamic legacy localStorage keys accurately', () => {
    expect(resolveLegacyLocalStorageDescriptor('settings/language')).toMatchObject({
      scope: 'profile',
      key: 'preferences/language',
      namespace: 'preferences',
      antiFoucKey: 'settings/language',
    })
    expect(resolveLegacyLocalStorageDescriptor('settings/providers/configured')).toMatchObject({
      scope: 'profile',
      key: 'connections/providers.configured',
      namespace: 'connections',
      syncGroup: 'providers',
      secret: true,
    })
    expect(resolveLegacyLocalStorageDescriptor('settings/live2d/render-scale')).toMatchObject({
      scope: 'device',
      key: 'render/live2d.render-scale',
      namespace: 'render',
    })
    expect(resolveLegacyLocalStorageDescriptor('settings/models/m1/live2d/scale')).toMatchObject({
      scope: 'profile',
      key: 'modelSettings/m1/live2d/scale',
      namespace: 'modelSettings',
      syncGroup: 'characters',
    })
    expect(resolveLegacyLocalStorageDescriptor('settings/consciousness/reasoning')).toMatchObject({
      scope: 'profile',
      key: 'defaults/consciousness.reasoning',
      namespace: 'defaults',
    })
    expect(resolveLegacyLocalStorageDescriptor('settings/factorio/server-port')).toMatchObject({
      scope: 'device',
      key: 'integrations/factorio.server-port',
      namespace: 'integrations',
    })
  })

  it('parses legacy localStorage values while preserving long numeric IDs as strings', () => {
    expect(parseLegacyLocalStorageValue('true')).toBe(true)
    expect(parseLegacyLocalStorageValue('false')).toBe(false)
    expect(parseLegacyLocalStorageValue('null')).toBeNull()
    expect(parseLegacyLocalStorageValue('220.44')).toBe(220.44)
    expect(parseLegacyLocalStorageValue('{"a":1}')).toEqual({ a: 1 })
    expect(parseLegacyLocalStorageValue('[1,2]')).toEqual([1, 2])
    expect(parseLegacyLocalStorageValue('en')).toBe('en')
    // 18-digit Discord snowflake ID must remain a string to avoid float precision loss.
    expect(parseLegacyLocalStorageValue('123456789012345678')).toBe('123456789012345678')
  })

  it('persists profile, device, and model-scoped settings in reactive refs', () => {
    const language = useProfileSetting('preferences/language', 'en')
    const maxFps = useDeviceSetting('render/live2d.max-fps', 0)

    language.value = 'zh-Hans'
    maxFps.value = 60

    expect(getProfileSettingValue('preferences/language')).toBe('zh-Hans')
    expect(getDeviceSettingValue('render/live2d.max-fps')).toBe(60)

    setActiveDisplayModelForSettings('live2d', 'model-a')
    const scale = useModelScopedSetting('live2d', 'settings/live2d/scale', 1)
    scale.value = 1.5
    expect(getProfileSettingValue(modelScopedSettingKey('model-a', 'settings/live2d/scale'))).toBe(1.5)

    setActiveDisplayModelForSettings('live2d', 'model-b')
    expect(scale.value).toBe(1)

    removeDisplayModelSettings('model-a')
    expect(getProfileSettingValue(modelScopedSettingKey('model-a', 'settings/live2d/scale'))).toBeUndefined()
  })
})
