// @vitest-environment jsdom

import {
  getProfileSettingValue,
  seedDeviceSetting,
  seedProfileSetting,
} from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

import { syncCategories, useSyncPreferencesStore } from './sync-preferences'

describe('sync preferences', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('keeps Steam settings local even when provider sync was enabled elsewhere', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    try {
      const store = useSyncPreferencesStore()
      store.setEnabled('settings', true)
      expect(store.isEnabled('settings')).toBe(false)
      expect(store.isEnabled('characters')).toBe(true)
    }
    finally {
      vi.unstubAllEnvs()
    }
  })

  it('turns every sync on by default', () => {
    const store = useSyncPreferencesStore()

    for (const category of syncCategories)
      expect(store.isEnabled(category)).toBe(true)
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
    expect(store.isEnabled('settings')).toBe(true)
  })

  it('copies the experiment choices only once', async () => {
    seedDeviceSetting('telemetry.feature-flags', { [JSON.stringify(['character-card-sync', null])]: false })
    useSyncPreferencesStore().setEnabled('characters', true)
    await nextTick()

    setActivePinia(createPinia())

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
  })

  it('takes the defaults when the experiment choices are unreadable', () => {
    seedDeviceSetting('telemetry.feature-flags', '{')

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
  })

  it.each(['chats', 'character-cards', 'display-models'])('keeps the character sync off when the replaced %s switch was off', (key) => {
    seedProfileSetting('sync.preferences', { [key]: false, providers: true })

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(false)
  })

  it('keeps the character sync on when the replaced switches were on', () => {
    seedProfileSetting('sync.preferences', { 'chats': true, 'character-cards': true })

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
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
