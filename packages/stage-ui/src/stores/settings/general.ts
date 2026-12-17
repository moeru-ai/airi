import messages from '@proj-airi/i18n/locales'

import { resolveSupportedLocale } from '@proj-airi/i18n'
import { getProfileSettingValue, useDeviceSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { onMounted } from 'vue'

export const useSettingsGeneral = defineStore('settings-general', () => {
  const language = useProfileSetting<string>('preferences/language', '')
  const streamerMode = useDeviceSetting<boolean>('render/streamer-mode', false)

  const disableTransitions = useDeviceSetting<boolean>('render/disable-transitions', true)
  const usePageSpecificTransitions = useDeviceSetting<boolean>('render/use-page-specific-transitions', true)

  const websocketSecureEnabled = useDeviceSetting<boolean>('integrations/websocket.secure-enabled', false)

  function getLanguage() {
    let language = getProfileSettingValue<string>('preferences/language')

    if (!language) {
      // Fallback to browser language
      language = navigator.language || 'en'
    }

    return resolveSupportedLocale(language, Object.keys(messages!))
  }

  function resetState() {
    language.reset()
    streamerMode.reset()
    disableTransitions.reset()
    usePageSpecificTransitions.reset()
    websocketSecureEnabled.reset()
  }

  onMounted(() => language.value = getLanguage())

  return {
    language,
    streamerMode,
    disableTransitions,
    usePageSpecificTransitions,
    websocketSecureEnabled,
    getLanguage,
    resetState,
  }
})
