import type { Ref } from 'vue'

import { defineProfileSetting, getProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { watch } from 'vue'
import { useI18n } from 'vue-i18n'

// The settings that this module reads and writes.
defineProfileSetting('app', 'language', { syncGroup: 'preferences', mirror: 'settings/language' })

/**
 * Manages language sync between renderer and main process, guarding
 * against Electron localStorage flush issues on restart.
 *
 * Use when:
 * - Electron restarts and renderer localStorage may not have been flushed
 *
 * Expects:
 * - `language` is the reactive language ref from the settings store
 * - `getMainLocale` returns the raw locale persisted in main-process config
 *   (`undefined` when no config exists yet, a string when user saved one)
 * - `setLocale` syncs the renderer locale back to main process
 *
 * Returns:
 * - `restore()` to be called during component onMounted
 */
export function useLanguage(
  language: Ref<string>,
  getMainLocale: () => Promise<unknown>,
  setLocale: (locale: string) => Promise<unknown> | unknown,
) {
  const i18n = useI18n()
  const persistedLanguage = getProfileSettingValue<string>('app.language')
  const hasPersistedLanguage = typeof persistedLanguage === 'string' && persistedLanguage !== ''
  let isLocaleSynced = false

  if (language.value) {
    i18n.locale.value = language.value
    document.documentElement.lang = i18n.locale.value
  }

  // Guard: do not propagate the store's navigator.language fallback back
  // to main-process config before we have verified the correct locale.
  watch(language, () => {
    i18n.locale.value = language.value || 'en'
    document.documentElement.lang = i18n.locale.value
    if (isLocaleSynced) {
      void setLocale(language.value || 'en')
    }
  })

  async function restore() {
    // Only trust main-process locale when renderer has lost its own setting.
    // When main returns undefined, no language has ever been explicitly saved
    // (true first launch), so we keep the renderer's OS-detected fallback.
    // When main returns a string, that is the user's explicit choice.
    if (!hasPersistedLanguage) {
      try {
        const mainLocale = await getMainLocale()
        if (typeof mainLocale === 'string' && mainLocale && mainLocale !== language.value) {
          language.value = mainLocale
        }
      }
      catch (error) {
        console.warn('[useLanguage] Failed to get locale from main process, using fallback:', error)
      }
    }
    if (language.value) {
      i18n.locale.value = language.value
      document.documentElement.lang = i18n.locale.value
    }
    isLocaleSynced = true
    void setLocale(language.value || 'en')
  }

  return { restore }
}
