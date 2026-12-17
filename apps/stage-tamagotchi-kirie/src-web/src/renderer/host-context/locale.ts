import { defineProfileSetting, getProfileSettingValue, setProfileSettingValue } from '@proj-airi/stage-shared/storage'

const localeSettingKey = defineProfileSetting('app', 'language', { syncGroup: 'preferences', mirror: 'settings/language' })

export interface HostLocale {
  get: () => Promise<string | undefined>
  set: (locale: string) => Promise<void>
}

export function useHostLocale(): HostLocale {
  return {
    async get() {
      return getProfileSettingValue<string>(localeSettingKey) || undefined
    },
    async set(locale) {
      setProfileSettingValue(localeSettingKey, locale)
    },
  }
}
