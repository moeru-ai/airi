import type { SyncCategory } from '../stores/sync-preferences'

import { computed, ref } from 'vue'

import { syncCategories, useSyncPreferencesStore } from '../stores/sync-preferences'

/** The position of each sync switch in a choice. */
export type SyncSwitches = Record<SyncCategory, boolean>

/** The switches that the main switch turns on. Credentials stay on the device until the user turns them on. */
const MAIN_SWITCH_ON: Readonly<SyncSwitches> = {
  characters: true,
  settings: true,
  secrets: false,
}

/** The switches after the user turns the main switch on or off. */
export function switchesForMainSwitch(on: boolean): SyncSwitches {
  return on
    ? { ...MAIN_SWITCH_ON }
    : Object.fromEntries(syncCategories.map(category => [category, false])) as SyncSwitches
}

/** The main switch shows on while any kind syncs. */
export function isMainSwitchOn(switches: Readonly<SyncSwitches>): boolean {
  return syncCategories.some(category => switches[category])
}

/**
 * The sync choice that the sign-in and the sync choice dialog show. It starts from the switches of this profile,
 * and `confirm` saves it and records that the user chose.
 *
 * Use when:
 * - A surface asks what syncs to the account before the first sync.
 */
export function useSyncChoice() {
  const syncPreferences = useSyncPreferencesStore()

  function currentSwitches(): SyncSwitches {
    return Object.fromEntries(syncCategories.map(category => [category, syncPreferences.isSwitchOn(category)])) as SyncSwitches
  }

  const switches = ref<SyncSwitches>(currentSwitches())
  const mainSwitch = computed({
    get: () => isMainSwitchOn(switches.value),
    set: (on: boolean) => {
      switches.value = switchesForMainSwitch(on)
    },
  })

  function setSwitch(category: SyncCategory, on: boolean) {
    switches.value = { ...switches.value, [category]: on }
  }

  /** Starts again from the switches of this profile, for example when the dialog opens again. */
  function reset() {
    switches.value = currentSwitches()
  }

  function confirm() {
    syncPreferences.choose(switches.value)
  }

  return {
    switches,
    mainSwitch,
    setSwitch,
    reset,
    confirm,
  }
}
