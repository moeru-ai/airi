import { getProfileSettingValue, setProfileSettingValue } from '@proj-airi/stage-shared/storage'

const localeSettingKey = 'preferences/language'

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
