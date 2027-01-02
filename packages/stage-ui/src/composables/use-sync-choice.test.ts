// @vitest-environment jsdom

import { seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { useSyncPreferencesStore } from '../stores/sync-preferences'
import { isMainSwitchOn, switchesForMainSwitch, useSyncChoice } from './use-sync-choice'

describe('the main sync switch', () => {
  it('turns characters and settings on, and leaves API keys off', () => {
    expect(switchesForMainSwitch(true)).toEqual({ characters: true, settings: true, secrets: false })
  })

  it('turns every kind off', () => {
    expect(switchesForMainSwitch(false)).toEqual({ characters: false, settings: false, secrets: false })
  })

  it('shows on while any kind syncs', () => {
    expect(isMainSwitchOn({ characters: false, settings: false, secrets: true })).toBe(true)
    expect(isMainSwitchOn({ characters: false, settings: false, secrets: false })).toBe(false)
  })
})

describe('useSyncChoice', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('starts from the switches of the profile, and saves the choice', () => {
    const choice = useSyncChoice()

    expect(choice.switches.value).toEqual({ characters: true, settings: true, secrets: false })
    expect(choice.mainSwitch.value).toBe(true)

    choice.setSwitch('secrets', true)
    choice.confirm()

    const syncPreferences = useSyncPreferencesStore()
    expect(syncPreferences.chosen).toBe(true)
    expect(syncPreferences.isEnabled('characters')).toBe(true)
    expect(syncPreferences.isEnabled('secrets')).toBe(true)
  })

  it('keeps everything on the device when the main switch turns off', () => {
    const choice = useSyncChoice()

    choice.mainSwitch.value = false
    choice.confirm()

    const syncPreferences = useSyncPreferencesStore()
    expect(syncPreferences.chosen).toBe(true)
    expect(syncPreferences.isEnabled('characters')).toBe(false)
    expect(syncPreferences.isEnabled('settings')).toBe(false)
    expect(syncPreferences.isEnabled('secrets')).toBe(false)
  })

  it('starts with the character sync off on a device that turned it off before', () => {
    seedProfileSetting('sync.preferences', { characters: false })

    expect(useSyncChoice().switches.value).toEqual({ characters: false, settings: true, secrets: false })
  })
})
