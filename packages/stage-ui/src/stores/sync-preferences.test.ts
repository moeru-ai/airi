// @vitest-environment jsdom

import {
  getProfileSettingValue,
  seedDeviceSetting,
  seedProfileSetting,
} from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'

import { syncCategories, useSyncPreferencesStore } from './sync-preferences'

describe('sync preferences', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('syncs nothing until the user chooses', () => {
    const store = useSyncPreferencesStore()

    expect(store.chosen).toBe(false)
    for (const category of syncCategories)
      expect(store.isEnabled(category)).toBe(false)
  })

  it('starts with characters and settings on and API keys off', () => {
    const store = useSyncPreferencesStore()

    expect(store.isSwitchOn('characters')).toBe(true)
    expect(store.isSwitchOn('settings')).toBe(true)
    expect(store.isSwitchOn('secrets')).toBe(false)
  })

  it('syncs what the user chose', async () => {
    const store = useSyncPreferencesStore()
    store.choose({ characters: true, settings: false, secrets: true })
    await nextTick()

    expect(store.chosen).toBe(true)
    expect(store.isEnabled('characters')).toBe(true)
    expect(store.isEnabled('settings')).toBe(false)
    expect(store.isEnabled('secrets')).toBe(true)
    expect(getProfileSettingValue('sync.preferences')).toEqual({ characters: true, settings: false, secrets: true })
  })

  it('replaces the old switches with a choice', async () => {
    seedProfileSetting('sync.preferences', { chats: false, providers: false })
    useSyncPreferencesStore().choose({ characters: true, settings: true, secrets: false })
    await nextTick()

    expect(getProfileSettingValue('sync.preferences')).toEqual({ characters: true, settings: true, secrets: false })
  })

  it('records the choice when the user changes a switch in the settings', async () => {
    const store = useSyncPreferencesStore()
    store.setEnabled('secrets', true)
    await nextTick()

    expect(store.chosen).toBe(true)
    expect(store.isEnabled('characters')).toBe(true)
    expect(store.isEnabled('secrets')).toBe(true)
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

    expect(store.isSwitchOn('characters')).toBe(false)
    expect(store.isSwitchOn('settings')).toBe(true)
  })

  it('copies the experiment choices only once', async () => {
    seedDeviceSetting('telemetry.feature-flags', { [JSON.stringify(['character-card-sync', null])]: false })
    useSyncPreferencesStore().setEnabled('characters', true)
    await nextTick()

    setActivePinia(createPinia())

    expect(useSyncPreferencesStore().isSwitchOn('characters')).toBe(true)
  })

  it('takes the defaults when the experiment choices are unreadable', () => {
    seedDeviceSetting('telemetry.feature-flags', '{')

    expect(useSyncPreferencesStore().isSwitchOn('characters')).toBe(true)
  })

  it.each(['chats', 'character-cards', 'display-models'])('keeps the character sync off when the replaced %s switch was off', (key) => {
    seedProfileSetting('sync.preferences', { [key]: false, providers: true })

    expect(useSyncPreferencesStore().isSwitchOn('characters')).toBe(false)
  })

  it('keeps the character sync on when the replaced switches were on', () => {
    seedProfileSetting('sync.preferences', { 'chats': true, 'character-cards': true })

    expect(useSyncPreferencesStore().isSwitchOn('characters')).toBe(true)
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
    expect(store.isSwitchOn('settings')).toBe(false)

    store.setEnabled('settings', true)
    await nextTick()

    expect(store.isSwitchOn('settings')).toBe(true)
    expect(getProfileSettingValue('sync.preferences')).toEqual({ settings: true })
  })
})
