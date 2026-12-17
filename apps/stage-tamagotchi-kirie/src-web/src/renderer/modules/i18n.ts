import messages from '@proj-airi/i18n/locales'

import { createFallbackOptions, resolveSupportedLocale } from '@proj-airi/i18n'
import { getProfileSettingValue } from '@proj-airi/stage-shared/storage'
import { createI18n } from 'vue-i18n'

function getLocale() {
  let language = getProfileSettingValue<string>('preferences/language')

  if (!language) {
    // Fallback to browser language
    language = navigator.language || 'en'
  }

  return resolveSupportedLocale(language, Object.keys(messages!))
}

export const i18n = createI18n({
  legacy: false,
  locale: getLocale(),
  messages,
  ...createFallbackOptions(console.error),
})
