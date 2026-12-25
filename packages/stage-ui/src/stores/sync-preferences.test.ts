// @vitest-environment jsdom

import {
  defineDeviceSetting,
  getProfileSettingValue,
  seedDeviceSetting,
  seedProfileSetting,
} from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'

import { syncCategories, useSyncPreferencesStore } from './sync-preferences'

defineDeviceSetting('telemetry', 'feature-flags')

describe('sync preferences', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('keeps every sync off by default', () => {
    const store = useSyncPreferencesStore()

    for (const category of syncCategories)
      expect(store.isEnabled(category)).toBe(false)
  })

  // Storage takes the change after the current tick.
  it('saves a switch on the device', async () => {
    useSyncPreferencesStore().setEnabled('settings', false)
    await nextTick()

    expect(getProfileSettingValue('sync.preferences')).toEqual({ settings: false })
  })

  it('keeps the character sync off that the experiment turned off', () => {
    seedDeviceSetting('telemetry.feature-flags', {
      [JSON.stringify(['character-card-sync', null])]: false,
      [JSON.stringify(['display-model-sync', null])]: true,
      [JSON.stringify(['fullscreen-workspace', null])]: true,
    })
    const store = useSyncPreferencesStore()

    expect(store.isEnabled('characters')).toBe(false)
    expect(store.isEnabled('settings')).toBe(false)
  })

  it('keeps an explicit choice after the store restarts', async () => {
    seedDeviceSetting('telemetry.feature-flags', { [JSON.stringify(['character-card-sync', null])]: false })
    useSyncPreferencesStore().setEnabled('characters', true)
    await nextTick()

    setActivePinia(createPinia())

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
  })

  it('takes the defaults when the experiment choices are unreadable', () => {
    seedDeviceSetting('telemetry.feature-flags', '{')

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(false)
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

  it.each(['chats', 'character-cards', 'display-models'])('keeps the character sync off when the replaced %s switch was off', (key) => {
    seedProfileSetting('sync.preferences', { [key]: false, providers: true })

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(false)
  })

  it('does not extend consent for older switches to a whole category', () => {
    seedProfileSetting('sync.preferences', { 'chats': true, 'character-cards': true, 'display-models': true, 'providers': true })
    const store = useSyncPreferencesStore()

    expect(store.isEnabled('characters')).toBe(false)
    expect(store.isEnabled('settings')).toBe(false)
  })

  it('replaces the old switches with the new choice', async () => {
    seedProfileSetting('sync.preferences', { 'chats': false, 'display-models': true, 'providers': false })
    useSyncPreferencesStore().setEnabled('characters', true)
    await nextTick()

    expect(getProfileSettingValue('sync.preferences')).toEqual({ characters: true, providers: false })
  })

  it('keeps the settings sync off on a device that turned the provider sync off, until the user turns it on', async () => {
    seedProfileSetting('sync.preferences', { providers: false })
    const store = useSyncPreferencesStore()
    expect(store.isEnabled('settings')).toBe(false)

    store.setEnabled('settings', true)
    await nextTick()

    expect(store.isEnabled('settings')).toBe(true)
    expect(getProfileSettingValue('sync.preferences')).toEqual({ settings: true })
  })
})
