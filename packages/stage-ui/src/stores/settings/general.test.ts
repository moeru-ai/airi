import { createTestingPinia } from '@pinia/testing'
import { getProfileSettingValue, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSettingsGeneral } from './general'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}))

describe('store settings-general', () => {
  beforeEach(() => {
    const pinia = createTestingPinia({ createSpy: vi.fn, stubActions: false })
    setActivePinia(pinia)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // ROOT CAUSE:
  // https://github.com/moeru-ai/airi/issues/1658
  // When Electron client is fully restarted, persisted settings may not be
  // flushed to disk. On next startup, getLanguage() finds no persisted value
  // and falls back to navigator.language (OS locale), ignoring the user's
  // previous selection.
  it('issue #1658: falls back to navigator.language when persisted language is empty', () => {
    // Simulate Electron restart where persisted language setting is absent
    vi.stubGlobal('navigator', { language: 'zh-CN' })

    const settingsStore = useSettingsGeneral()
    const resolvedLanguage = settingsStore.getLanguage()

    // navigator.language 'zh-CN' gets remapped to 'zh-Hans'
    expect(resolvedLanguage).toBe('zh-Hans')
    expect(getProfileSettingValue('preferences/language')).toBeUndefined()
  })

  it('issue #1658: returns persisted language when profile settings has a value', () => {
    // User previously selected Traditional Chinese
    seedProfileSetting('preferences/language', 'zh-Hant')
    vi.stubGlobal('navigator', { language: 'zh-CN' })

    const settingsStore = useSettingsGeneral()
    const resolvedLanguage = settingsStore.getLanguage()

    // Should respect the persisted language, not fallback to navigator.language
    expect(resolvedLanguage).toBe('zh-Hant')
  })
})
