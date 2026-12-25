import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { boolean, parse, record, string } from 'valibot'

// The settings that this module reads and writes.
defineProfileSetting('sync', 'preferences', { syncGroup: 'none' })

/**
 * The kinds of data that sync to the signed-in account. Each kind has its own switch.
 *
 * - `characters`: a character and everything it owns, as one whole. That is the character cards, the chats, the
 *   memories, the model settings, the imported Live2D and VRM models, the backgrounds, and the MMD motions.
 * - `settings`: the settings of the app, the provider connections with their API keys, and the recipes. The account
 *   stores keys sealed.
 */
export const syncCategories = ['characters', 'settings'] as const

export type SyncCategory = typeof syncCategories[number]

const replacedCharacterKeys = ['chats', 'character-cards', 'display-models'] as const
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

/**
 * Sync requires an explicit choice in the local profile. Earlier switches covered only part of each
 * category. They cannot authorize uploads of the rest, including chat history and API keys.
 */
export const useSyncPreferencesStore = defineStore('sync-preferences', () => {
  const preferences = useProfileSetting<Record<string, boolean>>('sync.preferences', () => ({}), {
    deserialize: deserializePreferences,
  })

  function isEnabled(category: SyncCategory): boolean {
    return preferences.value[category] === true
  }

  function setEnabled(category: SyncCategory, enabled: boolean) {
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
    isEnabled,
    setEnabled,
  }
})
