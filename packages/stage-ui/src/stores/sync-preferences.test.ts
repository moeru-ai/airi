// @vitest-environment jsdom

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'

import { syncCategories, useSyncPreferencesStore } from './sync-preferences'

describe('sync preferences', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('turns every sync on by default', () => {
    const store = useSyncPreferencesStore()

    for (const category of syncCategories)
      expect(store.isEnabled(category)).toBe(true)
  })

  // Storage takes the change after the current tick.
  it('saves a switch on the device', async () => {
    useSyncPreferencesStore().setEnabled('providers', false)
    await nextTick()

    expect(JSON.parse(localStorage.getItem('settings/sync') ?? '{}')).toEqual({ providers: false })
  })

  it('keeps the character sync off that the experiment turned off', () => {
    localStorage.setItem('settings/feature-flags', JSON.stringify({
      [JSON.stringify(['character-card-sync', null])]: false,
      [JSON.stringify(['display-model-sync', null])]: true,
      [JSON.stringify(['fullscreen-workspace', null])]: true,
    }))
    const store = useSyncPreferencesStore()

    expect(store.isEnabled('characters')).toBe(false)
    expect(store.isEnabled('providers')).toBe(true)
  })

  it('copies the experiment choices only once', async () => {
    localStorage.setItem('settings/feature-flags', JSON.stringify({ [JSON.stringify(['character-card-sync', null])]: false }))
    useSyncPreferencesStore().setEnabled('characters', true)
    await nextTick()

    setActivePinia(createPinia())

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
  })

  it('takes the defaults when the experiment choices are unreadable', () => {
    localStorage.setItem('settings/feature-flags', '{')

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
  })

  it.each(['chats', 'character-cards', 'display-models'])('keeps the character sync off when the replaced %s switch was off', (key) => {
    localStorage.setItem('settings/sync', JSON.stringify({ [key]: false, providers: true }))

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(false)
  })

  it('keeps the character sync on when the replaced switches were on', () => {
    localStorage.setItem('settings/sync', JSON.stringify({ 'chats': true, 'character-cards': true }))

    expect(useSyncPreferencesStore().isEnabled('characters')).toBe(true)
  })

  it('replaces the old switches with the new choice', async () => {
    localStorage.setItem('settings/sync', JSON.stringify({ 'chats': false, 'display-models': true, 'providers': false }))
    useSyncPreferencesStore().setEnabled('characters', true)
    await nextTick()

    expect(JSON.parse(localStorage.getItem('settings/sync') ?? '{}')).toEqual({ characters: true, providers: false })
  })
})
