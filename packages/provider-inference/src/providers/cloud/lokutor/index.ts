import type { ModelInfo, ProviderContext, ProviderTranslator, VoiceInfo } from '../../../types'

import { createOpenAI } from '@xsai-ext/providers/create'
import { z } from 'zod'

import { defineProvider } from '../../registry'

const LOKUTOR_BASE_URL = 'https://api.lokutor.com/v1/'

const lokutorConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default(LOKUTOR_BASE_URL),
})

type LokutorConfig = z.input<typeof lokutorConfigSchema>

/** One entry of `GET /audio/voices`. The endpoint needs no API key. */
interface LokutorVoice {
  id: string
  name?: string
  gender?: string
  languages?: string[]
}

function createLokutorConfigSchema(t: ProviderTranslator) {
  return lokutorConfigSchema.extend({
    apiKey: lokutorConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: lokutorConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  })
}

function lokutorBaseUrl(config: LokutorConfig) {
  const baseUrl = config.baseUrl?.trim() || LOKUTOR_BASE_URL
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
}

function createLokutorProvider(config: LokutorConfig) {
  return createOpenAI(config.apiKey.trim(), lokutorBaseUrl(config))
}

function createLokutorTranscriptionProvider(config: LokutorConfig) {
  const provider = createLokutorProvider(config)
  const transcription = provider.transcription.bind(provider)
  provider.transcription = (model: string, extraOptions?: Record<string, unknown>) => ({
    ...transcription(model),
    ...extraOptions,
  })
  return provider
}

function createLokutorValidators(id: string) {
  return {
    validateConfig: [
      ({ t }: ProviderContext) => ({
        id: `${id}:check-config`,
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config: LokutorConfig) => {
          const errors: Array<{ error: unknown }> = []
          const apiKey = config.apiKey?.trim() ?? ''
          const baseUrl = config.baseUrl?.trim() ?? ''

          if (!apiKey)
            errors.push({ error: new Error('API key is required.') })

          if (!baseUrl) {
            errors.push({ error: new Error('Base URL is required.') })
          }
          else {
            try {
              if (!new URL(baseUrl).host)
                errors.push({ error: new Error('Base URL is not absolute. Try to include a scheme (http:// or https://).') })
              else if (!baseUrl.endsWith('/'))
                errors.push({ error: new Error('Base URL must end with a trailing slash (/).') })
            }
            catch {
              errors.push({ error: new Error('Base URL is not absolute. Try to include a scheme (http:// or https://).') })
            }
          }

          return {
            errors,
            reason: errors.map(item => (item.error as Error).message).join(', '),
            reasonKey: '',
            valid: errors.length === 0,
          }
        },
      }),
    ],
  }
}

/** Gives the English name of a language code, or the code when it is not a valid language tag. */
function languageTitle(languageNames: Intl.DisplayNames, code: string) {
  try {
    return languageNames.of(code) ?? code
  }
  catch {
    return code
  }
}

/**
 * Maps the Lokutor voice catalog to voice entries.
 *
 * Each voice speaks every language that it lists. The catalog also lists regional variants,
 * for example `es-MX`. A voice entry keeps one code for each language.
 */
function toLokutorVoices(voices: LokutorVoice[]): VoiceInfo[] {
  const languageNames = new Intl.DisplayNames(['en'], { type: 'language' })

  return voices.map((voice) => {
    const codes = new Set((voice.languages ?? []).map(code => code.split('-')[0]).filter(code => code !== ''))

    return {
      id: voice.id,
      name: voice.name ? `${voice.name} (${voice.id})` : voice.id,
      provider: 'lokutor-speech',
      gender: voice.gender,
      languages: [...codes].map(code => ({ code, title: languageTitle(languageNames, code) })),
    }
  })
}

// Lokutor serves every voice and every language with one model. The API takes
// the OpenAI model names, so AIRI sends `tts-1` and `whisper-1`.
const lokutorSpeechModels: ModelInfo[] = [
  {
    id: 'tts-1',
    name: 'tts-1',
    provider: 'lokutor-speech',
    description: 'Lokutor speech synthesis for every voice and language',
    contextLength: 0,
    deprecated: false,
  },
]

const lokutorTranscriptionModels: ModelInfo[] = [
  {
    id: 'whisper-1',
    name: 'whisper-1',
    provider: 'lokutor-transcription',
    description: 'Lokutor speech recognition',
    contextLength: 0,
    deprecated: false,
  },
]

export const providerLokutorSpeech = defineProvider<LokutorConfig, 'lokutor-speech'>({
  id: 'lokutor-speech',
  name: 'Lokutor',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.lokutor.title'),
  description: 'Speech in 13 languages with voice cloning, from Lokutor\'s own models.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.lokutor.description'),
  tasks: ['text-to-speech'],
  icon: 'i-solar:volume-loud-bold-duotone',
  createProviderConfig: ({ t }) => createLokutorConfigSchema(t),
  createProvider: createLokutorProvider,
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createLokutorValidators('lokutor-speech'),
  extraMethods: {
    listModels: async () => lokutorSpeechModels,
    voiceCatalogConfig: ({ baseUrl }) => ({ baseUrl }),
    listVoices: async (config, _provider, _model, signal) => {
      const response = await fetch(`${lokutorBaseUrl(config)}audio/voices`, { signal })
      if (!response.ok)
        throw new Error(`Failed to list Lokutor voices: ${response.status} ${response.statusText}`)

      const body = await response.json() as { voices?: LokutorVoice[] }
      return toLokutorVoices(body.voices ?? [])
    },
  },
})

export const providerLokutorTranscription = defineProvider<LokutorConfig, 'lokutor-transcription'>({
  id: 'lokutor-transcription',
  name: 'Lokutor',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.lokutor.title'),
  description: 'Speech to text from Lokutor\'s own models.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.lokutor.transcription-description'),
  tasks: ['speech-to-text', 'automatic-speech-recognition', 'asr', 'stt'],
  icon: 'i-solar:microphone-bold-duotone',
  capabilities: {
    transcription: { protocol: 'http', generateOutput: true, streamOutput: false, streamInput: false },
  },
  createProviderConfig: ({ t }) => createLokutorConfigSchema(t),
  createProvider: createLokutorTranscriptionProvider,
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createLokutorValidators('lokutor-transcription'),
  extraMethods: {
    listModels: async () => lokutorTranscriptionModels,
  },
})
