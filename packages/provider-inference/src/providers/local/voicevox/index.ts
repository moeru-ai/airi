import { defineVoicevoxFamilyProvider } from './define'

export const providerVoicevox = defineVoicevoxFamilyProvider({
  defaultBaseUrl: 'http://localhost:50021/',
  description: 'voicevox.hiroshiba.jp',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.voicevox.description'),
  id: 'voicevox',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.voicevox.title'),
  name: 'VOICEVOX',
})

export const providerAivisSpeech = defineVoicevoxFamilyProvider({
  defaultBaseUrl: 'http://localhost:10101/',
  description: 'aivis-project.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.aivis-speech.description'),
  id: 'aivis-speech',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.aivis-speech.title'),
  name: 'AivisSpeech',
})
