// @vitest-environment jsdom

import { getProfileSettingValue, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'

import { syncCategories, useSyncPreferencesStore } from './sync-preferences'

describe('sync preferences', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('keeps a new profile local until the user opts in', () => {
    const store = useSyncPreferencesStore()
    expect(store.isEnabled('characters')).toBe(false)
    expect(store.isEnabled('settings')).toBe(false)
  })

  it('keeps both categories off when the saved choices are unreadable', () => {
    seedProfileSetting('sync.preferences', '{')
    const store = useSyncPreferencesStore()

    for (const category of syncCategories)
      expect(store.isEnabled(category)).toBe(false)
  })

  it.each(syncCategories)('enables only the selected category after a restart (%s)', async (selected) => {
    useSyncPreferencesStore().setEnabled(selected, true)
    await nextTick()
    setActivePinia(createPinia())

    const store = useSyncPreferencesStore()
    expect(syncCategories.filter(store.isEnabled)).toEqual([selected])
  })

  it('does not extend consent for older switches to a whole category', () => {
    seedProfileSetting('sync.preferences', { 'chats': true, 'character-cards': true, 'display-models': true, 'providers': true })
    const store = useSyncPreferencesStore()

    expect(store.isEnabled('characters')).toBe(false)
    expect(store.isEnabled('settings')).toBe(false)
  })

  it('keeps older opt-outs until the user changes each category', async () => {
    seedProfileSetting('sync.preferences', { 'chats': false, 'display-models': true, 'providers': false })
    const store = useSyncPreferencesStore()
    expect(store.isEnabled('characters')).toBe(false)
    expect(store.isEnabled('settings')).toBe(false)

    store.setEnabled('characters', true)
    await nextTick()
    expect(getProfileSettingValue('sync.preferences')).toEqual({ characters: true, providers: false })
    expect(store.isEnabled('settings')).toBe(false)

    store.setEnabled('settings', true)
    await nextTick()
    expect(getProfileSettingValue('sync.preferences')).toEqual({ characters: true, settings: true })

    store.setEnabled('settings', false)
    await nextTick()
    expect(getProfileSettingValue('sync.preferences')).toEqual({ characters: true, settings: false })
  })
})
