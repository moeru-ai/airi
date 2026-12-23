import { beforeEach, describe, expect, it } from 'vitest'

import {
  applyRemoteProfileSetting,
  ConflictingSettingError,
  defineDeviceSetting,
  defineProfileSetting,
  generateProfileId,
  getDeviceSettingValue,
  getProfileSettingValue,
  legacyV0SettingTarget,
  modelScopedSettingKey,
  parseLegacyLocalStorageValue,
  profileDatabaseName,
  removeDisplayModelSettings,
  resetClientStorageForTesting,
  setActiveDisplayModelForSettings,
  UndeclaredSettingError,
  useDeviceSetting,
  useModelScopedSetting,
  useProfileSetting,
} from './index'

defineProfileSetting('app', 'language', { syncGroup: 'preferences', mirror: 'settings/language' })
defineDeviceSetting('live2d', 'max-fps')
const SYNCED_STORE_SETTING = defineProfileSetting('synced-store', 'model', { syncGroup: 'preferences' })

describe('stage-shared client storage (unit)', () => {
  beforeEach(async () => {
    await resetClientStorageForTesting()
  })

  it('gives a ref without change listening the value that the account sync applies', () => {
    const model = useProfileSetting(SYNCED_STORE_SETTING, 'local-model', { listenToChanges: false })
    model.value = 'edited-here'

    applyRemoteProfileSetting({
      key: SYNCED_STORE_SETTING,
      namespace: 'synced-store',
      value: 'from-account',
      revision: 0,
      dirty: 0,
      syncGroup: 'preferences',
      secret: false,
      updatedAt: Date.now() + 1000,
      deletedAt: null,
    })

    expect(model.value).toBe('from-account')
    expect(getProfileSettingValue(SYNCED_STORE_SETTING)).toBe('from-account')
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

  it('moves each v0 localStorage key to the setting that owns it now', () => {
    expect(legacyV0SettingTarget('settings/language')).toEqual({
      feature: 'app',
      scope: 'profile',
      key: 'app.language',
      syncGroup: 'preferences',
      mirror: 'settings/language',
    })
    expect(legacyV0SettingTarget('settings/providers/configured')).toMatchObject({
      scope: 'profile',
      key: 'providers.configured',
      syncGroup: 'providers',
      secret: true,
    })
    expect(legacyV0SettingTarget('settings/live2d/render-scale')).toEqual({
      feature: 'live2d',
      scope: 'device',
      key: 'live2d.render-scale',
    })
    expect(legacyV0SettingTarget('settings/models/m1/live2d/scale')).toMatchObject({
      scope: 'profile',
      key: 'avatar-model.m1.live2d.scale',
      syncGroup: 'characters',
    })
    expect(legacyV0SettingTarget('settings/consciousness/reasoning')).toMatchObject({
      scope: 'profile',
      key: 'consciousness.reasoning',
    })
    expect(legacyV0SettingTarget('settings/factorio/server-port')).toEqual({
      feature: 'factorio',
      scope: 'device',
      key: 'factorio.server-port',
    })
    expect(legacyV0SettingTarget('some-other-app/key')).toBeUndefined()
  })

  it('refuses a setting that no feature declared, and two different declarations of one key', () => {
    expect(() => useProfileSetting('undeclared.setting', 1)).toThrow(UndeclaredSettingError)
    defineProfileSetting('test-feature', 'value', { syncGroup: 'preferences' })
    expect(() => defineProfileSetting('test-feature', 'value', { syncGroup: 'preferences' })).not.toThrow()
    expect(() => defineProfileSetting('test-feature', 'value', { syncGroup: 'none' })).toThrow(ConflictingSettingError)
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
    const language = useProfileSetting('app.language', 'en')
    const maxFps = useDeviceSetting('live2d.max-fps', 0)

    language.value = 'zh-Hans'
    maxFps.value = 60

    expect(getProfileSettingValue('app.language')).toBe('zh-Hans')
    expect(getDeviceSettingValue('live2d.max-fps')).toBe(60)

    setActiveDisplayModelForSettings('live2d', 'model-a')
    const scale = useModelScopedSetting('live2d', 'live2d.scale', 1)
    scale.value = 1.5
    expect(getProfileSettingValue(modelScopedSettingKey('model-a', 'live2d.scale'))).toBe(1.5)

    setActiveDisplayModelForSettings('live2d', 'model-b')
    expect(scale.value).toBe(1)

    removeDisplayModelSettings('model-a')
    expect(getProfileSettingValue(modelScopedSettingKey('model-a', 'live2d.scale'))).toBeUndefined()
  })
})
