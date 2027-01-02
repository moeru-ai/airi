import { defineDeviceSetting, defineProfileSetting, getDeviceSettingValue, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { boolean, parse, record, string } from 'valibot'
import { computed } from 'vue'

// The settings that this module reads and writes.
defineProfileSetting('sync', 'preferences', { syncGroup: 'none' })
defineProfileSetting('sync', 'chosen', { syncGroup: 'none' })
defineDeviceSetting('telemetry', 'feature-flags')

/**
 * The kinds of data that sync to the signed-in account. Each kind has its own switch.
 *
 * - `characters`: a character and everything it owns, as one whole. That is the character cards, the chats, the
 *   memories, the model settings, the imported Live2D and VRM models, the backgrounds, and the MMD motions.
 * - `settings`: the settings of the app, the provider choices, and the recipes. It holds no credential.
 * - `secrets`: each setting that is a credential, for example the provider connections with their API keys. The
 *   account stores them sealed.
 */
export const syncCategories = ['characters', 'settings', 'secrets'] as const

export type SyncCategory = typeof syncCategories[number]

/**
 * The switches that `characters` replaced. A device that turned one of them off keeps `characters` off.
 * The order has no meaning.
 */
const replacedCharacterKeys = ['chats', 'character-cards', 'display-models'] as const

/** The switch that `settings` replaced. A device that turned it off keeps `settings` off. */
const replacedProvidersKey = 'providers'

const preferencesSchema = record(string(), boolean())
function deserializePreferences(raw: unknown): Record<string, boolean> {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    return parse(preferencesSchema, parsed)
  }
  catch {
    return {}
  }
}

// NOTICE:
// Card sync and model sync were experiments, so their choices are in the feature flag preferences.
// The first sync preferences copy them, so a device that turned a sync off keeps it off.
// Key format: `preferenceKey` in `stores/feature-flags.ts`.
// Removal condition: two stable releases after this store ships.
const experimentKeys: Readonly<Record<string, typeof replacedCharacterKeys[number]>> = {
  'character-card-sync': 'character-cards',
  'display-model-sync': 'display-models',
}

function experimentChoicesOf(flagPreferences: Record<string, boolean>): Record<string, boolean> {
  const choices: Record<string, boolean> = {}
  for (const [flagKey, category] of Object.entries(experimentKeys)) {
    const choice = flagPreferences[JSON.stringify([flagKey, null])]
    if (choice !== undefined)
      choices[category] = choice
  }
  return choices
}

/** The position of each switch before the user chose. Credentials stay on the device unless the user turns them on. */
const defaultSwitches: Readonly<Record<SyncCategory, boolean>> = {
  characters: true,
  settings: true,
  secrets: false,
}

/**
 * The sync switches of this device. A sync runs only while an account is signed in, and only after the user chose
 * what syncs: at sign-in, in the sync choice dialog, or in the account settings.
 *
 * The choices stay on the device and do not follow the account. Each window reads them from local storage.
 * A change in one window reaches the other windows through the storage event.
 */
export const useSyncPreferencesStore = defineStore('sync-preferences', () => {
  // Read once, only for the first value below. It never writes the feature flag preferences.
  // An unreadable value gives the default, so each sync takes its default.
  const rawFlags = getDeviceSettingValue('telemetry.feature-flags')
  const flagPreferences = rawFlags !== undefined ? deserializePreferences(rawFlags) : {}

  /**
   * Only a switch that the user changed has an entry.
   * The first value applies only while the profile has no saved preferences, and storage keeps it from then on.
   */
  const preferences = useProfileSetting<Record<string, boolean>>('sync.preferences', () => experimentChoicesOf(flagPreferences), {
    deserialize: deserializePreferences,
  })

  /** True after the user chose what syncs on this profile. Until then, nothing leaves the device. */
  const chosenSetting = useProfileSetting<boolean>('sync.chosen', false)
  const chosen = computed(() => chosenSetting.value === true)

  /** The position of a switch, also before the user chose. The sync choice dialog starts from it. */
  function isSwitchOn(category: SyncCategory): boolean {
    const choice = preferences.value[category]
    if (choice !== undefined)
      return choice
    // NOTICE:
    // `characters` replaced the switches of chats, cards, and models. One of them off keeps `characters` off.
    // So no data that the user kept back leaves the device.
    // Source: docs/ai/adr/2026-11-03-device-sync-switches.md, "One switch for a character".
    // Removal condition: two stable releases after the `characters` switch ships.
    if (category === 'characters' && replacedCharacterKeys.some(key => preferences.value[key] === false))
      return false
    // NOTICE:
    // `settings` replaced the `providers` switch. A device that turned it off keeps `settings` off.
    // So no key that the user kept back leaves the device.
    // Source: docs/ai/adr/2026-12-06-account-sync.md, "Three switches, and nothing syncs before a choice".
    // Removal condition: two stable releases after the `settings` switch ships.
    if (category === 'settings' && preferences.value[replacedProvidersKey] === false)
      return false
    return defaultSwitches[category]
  }

  /** Whether a sync runs: the user chose, and the switch is on. */
  function isEnabled(category: SyncCategory): boolean {
    return chosen.value && isSwitchOn(category)
  }

  /** Sets every switch at once and records the choice. The sign-in and the sync choice dialog call it. */
  function choose(switches: Readonly<Record<SyncCategory, boolean>>) {
    const next: Record<string, boolean> = { ...preferences.value, ...switches }
    for (const key of [...replacedCharacterKeys, replacedProvidersKey])
      Reflect.deleteProperty(next, key)
    preferences.value = next
    chosenSetting.value = true
  }

  /** Sets one switch. The account settings show every switch, so a change there also records the choice. */
  function setEnabled(category: SyncCategory, enabled: boolean) {
    if (!chosen.value)
      chosenSetting.value = true
    if (preferences.value[category] === enabled)
      return
    const next = { ...preferences.value, [category]: enabled }
    // The new choice decides from now on. The replaced switches would only repeat it.
    if (category === 'characters') {
      for (const key of replacedCharacterKeys)
        Reflect.deleteProperty(next, key)
    }
    if (category === 'settings')
      Reflect.deleteProperty(next, replacedProvidersKey)
    preferences.value = next
  }

  return {
    chosen,
    isSwitchOn,
    isEnabled,
    choose,
    setEnabled,
  }
})
