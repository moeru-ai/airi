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
defineProfileSetting('caption', 'translation-subtitle-enabled', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'translation-language', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'speaker-color', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'assistant-color', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'translation-color', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'speaker-stroke-color', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'assistant-stroke-color', { syncGroup: 'preferences' })
defineProfileSetting('caption', 'translation-stroke-color', { syncGroup: 'preferences' })

export const useSettingsGeneral = defineStore('settings-general', () => {
  const language = useProfileSetting<string>('app.language', '')
  const streamerMode = useDeviceSetting<boolean>('render.streamer-mode', false)

  const disableTransitions = useDeviceSetting<boolean>('render.disable-transitions', true)
  const usePageSpecificTransitions = useDeviceSetting<boolean>('render.use-page-specific-transitions', true)

  const websocketSecureEnabled = useDeviceSetting<boolean>('websocket.secure-enabled', false)

  const translationSubtitleEnabled = useProfileSetting<boolean>('caption.translation-subtitle-enabled', false)
  const translationLanguage = useProfileSetting<string>('caption.translation-language', 'zh-Hans')

  const captionSpeakerColor = useProfileSetting<string>('caption.speaker-color', '#ffffff')
  const captionAssistantColor = useProfileSetting<string>('caption.assistant-color', '#eff6ff')
  const captionTranslationColor = useProfileSetting<string>('caption.translation-color', '#dbeafe')

  const captionSpeakerStrokeColor = useProfileSetting<string>('caption.speaker-stroke-color', '#171717')
  const captionAssistantStrokeColor = useProfileSetting<string>('caption.assistant-stroke-color', '#93c5fd')
  const captionTranslationStrokeColor = useProfileSetting<string>('caption.translation-stroke-color', '#1e40af')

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
    translationSubtitleEnabled.reset()
    translationLanguage.reset()
    captionSpeakerColor.reset()
    captionAssistantColor.reset()
    captionTranslationColor.reset()
    captionSpeakerStrokeColor.reset()
    captionAssistantStrokeColor.reset()
    captionTranslationStrokeColor.reset()
  }

  onMounted(() => language.value = getLanguage())

  return {
    language,
    streamerMode,
    disableTransitions,
    usePageSpecificTransitions,
    websocketSecureEnabled,
    translationSubtitleEnabled,
    translationLanguage,
    captionSpeakerColor,
    captionAssistantColor,
    captionTranslationColor,
    captionSpeakerStrokeColor,
    captionAssistantStrokeColor,
    captionTranslationStrokeColor,
    getLanguage,
    resetState,
  }
})
