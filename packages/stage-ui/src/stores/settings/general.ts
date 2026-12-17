import messages from '@proj-airi/i18n/locales'

import { resolveSupportedLocale } from '@proj-airi/i18n'
import { defineDeviceSetting, defineProfileSetting, getProfileSettingValue, useDeviceSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { onMounted } from 'vue'

// The settings that this module reads and writes.
defineProfileSetting('app', 'language', { syncGroup: 'preferences', mirror: 'settings/language' })
defineDeviceSetting('render', 'disable-transitions')
defineDeviceSetting('render', 'use-page-specific-transitions')
defineDeviceSetting('render', 'streamer-mode')
defineDeviceSetting('websocket', 'secure-enabled')

export const useSettingsGeneral = defineStore('settings-general', () => {
  const language = useProfileSetting<string>('app.language', '')
  const streamerMode = useDeviceSetting<boolean>('render.streamer-mode', false)

  const disableTransitions = useDeviceSetting<boolean>('render.disable-transitions', true)
  const usePageSpecificTransitions = useDeviceSetting<boolean>('render.use-page-specific-transitions', true)

  const websocketSecureEnabled = useDeviceSetting<boolean>('websocket.secure-enabled', false)

  function getLanguage() {
    let language = getProfileSettingValue<string>('app.language')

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
