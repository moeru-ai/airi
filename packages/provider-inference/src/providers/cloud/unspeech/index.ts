import type {
  ListVoicesOptions,
  UnAlibabaCloudOptions,
  UnDeepgramOptions,
  UnMicrosoftOptions,
  UnVolcengineOptions,
  VoiceProviderWithExtraOptions,
} from 'unspeech'

import type { ProviderContext, ProviderTranslator } from '../../../types'

import {
  createUnAlibabaCloud,
  createUnDeepgram,
  createUnMicrosoft,
  createUnVolcengine,
  listVoices,
} from 'unspeech'
import { z } from 'zod'

import { adaptLegacySpeechProvider, createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

const unspeechConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default('https://unspeech.hyp3r.link/v1/'),
})

const microsoftSpeechConfigSchema = unspeechConfigSchema.extend({
  region: z.string().optional(),
})

const volcengineSpeechConfigSchema = unspeechConfigSchema.extend({
  app: z.object({ appId: z.string() }),
})

const fishAudioLatencySchema = z.enum(['low', 'balanced', 'normal'])

const fishAudioSpeechConfigSchema = unspeechConfigSchema.extend({
  latency: fishAudioLatencySchema.default('balanced'),
})

type UnspeechConfig = z.input<typeof unspeechConfigSchema>
type FishAudioSpeechConfig = z.input<typeof fishAudioSpeechConfigSchema>
type MicrosoftSpeechConfig = z.input<typeof microsoftSpeechConfigSchema>
type VolcengineSpeechConfig = z.input<typeof volcengineSpeechConfigSchema>

function createUnspeechConfigSchema(schema: typeof volcengineSpeechConfigSchema, t: ProviderTranslator): typeof volcengineSpeechConfigSchema
function createUnspeechConfigSchema(schema: typeof microsoftSpeechConfigSchema, t: ProviderTranslator): typeof microsoftSpeechConfigSchema
function createUnspeechConfigSchema(schema: typeof unspeechConfigSchema, t: ProviderTranslator): typeof unspeechConfigSchema
function createUnspeechConfigSchema(
  schema: typeof unspeechConfigSchema | typeof microsoftSpeechConfigSchema | typeof volcengineSpeechConfigSchema,
  t: ProviderTranslator,
) {
  return schema.extend({
    apiKey: schema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: schema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  })
}

function toListVoicesOptions<T>(provider: VoiceProviderWithExtraOptions<T>, options?: T): ListVoicesOptions {
  const { fetch: _fetch, ...voiceOptions } = provider.voice(options)
  return voiceOptions
}

function validateUnspeechConfig(config: UnspeechConfig, requireAppId = false) {
  const errors: Array<{ error: unknown }> = []
  const apiKey = config.apiKey?.trim() ?? ''
  const baseUrl = config.baseUrl?.trim() ?? ''

  if (!apiKey)
    errors.push({ error: new Error('API key is required.') })
  if (!baseUrl)
    errors.push({ error: new Error('Base URL is required.') })

  if (baseUrl) {
    try {
      const url = new URL(baseUrl)
      if (!url.host)
        errors.push({ error: new Error('Base URL is not absolute. Try to include a scheme (http:// or https://).') })
      else if (!baseUrl.endsWith('/'))
        errors.push({ error: new Error('Base URL must end with a trailing slash (/).') })
    }
    catch {
      errors.push({ error: new Error('Base URL is not absolute. Try to include a scheme (http:// or https://).') })
    }
  }

  if (requireAppId) {
    const appId = 'app' in config && config.app && typeof config.app === 'object' && 'appId' in config.app
      ? String(config.app.appId).trim()
      : ''
    if (!appId)
      errors.push({ error: new Error('App ID is required.') })
  }

  return {
    errors,
    reason: errors.map(item => (item.error as Error).message).join(', '),
    reasonKey: '',
    valid: errors.length === 0,
  }
}

function createUnspeechValidators<TConfig extends UnspeechConfig>(id: string, requireAppId = false) {
  return {
    validateConfig: [
      ({ t }: ProviderContext) => ({
        id: `${id}:check-config`,
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config: TConfig) => validateUnspeechConfig(config, requireAppId),
      }),
    ],
  }
}

export const providerDeepgramTts = defineProvider<UnspeechConfig, 'deepgram-tts'>({
  id: 'deepgram-tts',
  name: 'Deepgram',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.deepgram-tts.title'),
  description: 'deepgram.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.deepgram-tts.description'),
  tasks: ['text-to-speech'],
  icon: 'i-simple-icons:deepgram',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(unspeechConfigSchema, t),
  createProvider: config => adaptLegacySpeechProvider(createUnDeepgram(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as unknown as Parameters<typeof adaptLegacySpeechProvider>[0]),
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createUnspeechValidators('deepgram-tts'),
  extraMethods: {
    listModels: async () => [
      { id: 'aura-2', name: 'Aura 2', provider: 'deepgram-tts', description: 'Latest generation Aura model', deprecated: false },
      { id: 'aura-1', name: 'Aura 1', provider: 'deepgram-tts', description: 'First generation Aura model', deprecated: false },
      { id: 'aura', name: 'Aura (Legacy)', provider: 'deepgram-tts', description: 'Original Aura model', deprecated: true },
    ],
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    listVoices: async (config) => {
      const provider = createUnDeepgram(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as VoiceProviderWithExtraOptions<UnDeepgramOptions>
      const voices = await listVoices(toListVoicesOptions(provider))
      return voices.map(voice => ({
        id: voice.id,
        name: voice.name,
        provider: 'deepgram-tts',
        description: voice.description,
        languages: voice.languages,
        gender: voice.labels?.gender,
      }))
    },
  },
})

export const providerFishAudioSpeech = defineProvider<FishAudioSpeechConfig, 'fish-audio-speech'>({
  id: 'fish-audio-speech',
  name: 'Fish Audio',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.fish-audio-speech.title'),
  description: 'fish.audio',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.fish-audio-speech.description'),
  tasks: ['text-to-speech'],
  icon: 'i-lobe-icons:fishaudio',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(unspeechConfigSchema, t).extend({
    latency: fishAudioSpeechConfigSchema.shape.latency.meta({
      labelLocalized: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.label'),
      descriptionLocalized: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.description'),
      type: 'select',
      options: [
        { label: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.options.low'), value: 'low' },
        { label: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.options.balanced'), value: 'balanced' },
        { label: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.options.normal'), value: 'normal' },
      ],
    }),
  }),
  createProvider(config) {
    // `unspeech` declares `createUnFishAudio` in its types, but 0.1.20 and 0.1.23 do not export it at runtime.
    const client = createOpenAICompatibleProvider({
      apiKey: config.apiKey.trim(),
      baseURL: config.baseUrl?.trim() ?? '',
    })

    return {
      // The speech store passes the saved provider config as options. Only the latency belongs in the request.
      // It takes precedence, because a cached instance keeps the config that it was created with.
      speech: (model: string, options?: Record<string, unknown>) => client.speech(`fishaudio/${model}`, {
        extra_body: { latency: fishAudioLatencySchema.catch('balanced').parse(options?.latency ?? config.latency) },
      }),
    }
  },
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createUnspeechValidators('fish-audio-speech'),
  extraMethods: {
    // Fish Audio retires `s1` on 2026-12-31, so the list leaves it out.
    listModelCatalog: async () => ({
      models: [
        { id: 's2.1-pro', name: 'S2.1 Pro', provider: 'fish-audio-speech', description: '', deprecated: false },
        { id: 's2-pro', name: 'S2 Pro', provider: 'fish-audio-speech', description: '', deprecated: false },
        { id: 'drama-3', name: 'Drama 3', provider: 'fish-audio-speech', description: '', deprecated: false },
      ],
      defaultModel: 's2.1-pro',
    }),
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    // The public library is too large for a selector. `self=true` lists the voices of the account.
    // The user enters the ID of any other voice.
    listVoices: async (config, _provider, _model, signal) => {
      const voices = await listVoices({
        abortSignal: signal,
        apiKey: config.apiKey.trim(),
        baseURL: (config.baseUrl?.trim() ?? '').replace(/v1\/$/, ''),
        query: 'provider=fishaudio&self=true',
      })
      // `voices` can be null for an account without its own voices.
      if (!Array.isArray(voices))
        return []

      return voices.map(voice => ({
        id: voice.id,
        name: voice.name,
        provider: 'fish-audio-speech',
        description: voice.description,
        previewURL: voice.preview_audio_url,
        languages: voice.languages ?? [],
        gender: voice.labels?.gender,
      }))
    },
  },
})

export const providerMicrosoftSpeech = defineProvider<MicrosoftSpeechConfig, 'microsoft-speech'>({
  id: 'microsoft-speech',
  name: 'Microsoft / Azure Speech',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.microsoft-speech.title'),
  description: 'speech.microsoft.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.microsoft-speech.description'),
  tasks: ['text-to-speech'],
  iconColor: 'i-lobe-icons:microsoft',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(microsoftSpeechConfigSchema, t),
  createProvider: config => adaptLegacySpeechProvider(createUnMicrosoft(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as unknown as Parameters<typeof adaptLegacySpeechProvider>[0]),
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createUnspeechValidators('microsoft-speech'),
  extraMethods: {
    listModels: async () => [{ id: 'v1', name: 'v1', provider: 'microsoft-speech', description: '', deprecated: false }],
    voiceCatalogConfig: ({ apiKey, baseUrl, region }) => ({ apiKey, baseUrl, region }),
    listVoices: async (config) => {
      const provider = createUnMicrosoft(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as VoiceProviderWithExtraOptions<UnMicrosoftOptions>
      const voices = await listVoices(toListVoicesOptions(provider, { region: config.region ?? '' }))
      return voices.map(voice => ({
        id: voice.id,
        name: voice.name,
        provider: 'microsoft-speech',
        previewURL: voice.preview_audio_url,
        languages: voice.languages,
        gender: voice.labels?.gender,
      }))
    },
  },
})

export const providerAlibabaCloudModelStudio = defineProvider<UnspeechConfig, 'alibaba-cloud-model-studio'>({
  id: 'alibaba-cloud-model-studio',
  name: 'Alibaba Cloud Model Studio',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.alibaba-cloud-model-studio.title'),
  description: 'bailian.console.aliyun.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.alibaba-cloud-model-studio.description'),
  tasks: ['text-to-speech'],
  iconColor: 'i-lobe-icons:alibabacloud',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(unspeechConfigSchema, t),
  createProvider: config => adaptLegacySpeechProvider(createUnAlibabaCloud(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as unknown as Parameters<typeof adaptLegacySpeechProvider>[0]),
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createUnspeechValidators('alibaba-cloud-model-studio'),
  extraMethods: {
    listModels: async () => [
      { id: 'cosyvoice-v1', name: 'CosyVoice', provider: 'alibaba-cloud-model-studio', description: '', deprecated: false },
      { id: 'cosyvoice-v2', name: 'CosyVoice (New)', provider: 'alibaba-cloud-model-studio', description: '', deprecated: false },
    ],
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    listVoices: async (config) => {
      const provider = createUnAlibabaCloud(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as VoiceProviderWithExtraOptions<UnAlibabaCloudOptions>
      const voices = await listVoices(toListVoicesOptions(provider))
      return voices.map(voice => ({
        id: voice.id,
        name: voice.name,
        provider: 'alibaba-cloud-model-studio',
        compatibleModels: voice.compatible_models,
        previewURL: voice.preview_audio_url,
        languages: voice.languages,
        gender: voice.labels?.gender,
      }))
    },
  },
})

export const providerVolcengineSpeech = defineProvider<VolcengineSpeechConfig, 'volcengine'>({
  id: 'volcengine',
  name: 'Volcengine',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine.title'),
  description: 'volcengine.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine.description'),
  tasks: ['text-to-speech'],
  iconColor: 'i-lobe-icons:volcengine',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(volcengineSpeechConfigSchema, t),
  createProvider: config => adaptLegacySpeechProvider(createUnVolcengine(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as unknown as Parameters<typeof adaptLegacySpeechProvider>[0]),
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim() && config.app?.appId.trim()),
  validators: createUnspeechValidators<VolcengineSpeechConfig>('volcengine', true),
  extraMethods: {
    listModels: async () => [{ id: 'v1', name: 'v1', provider: 'volcano-engine', description: '', deprecated: false }],
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    listVoices: async (config) => {
      const provider = createUnVolcengine(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as VoiceProviderWithExtraOptions<UnVolcengineOptions>
      const voices = await listVoices(toListVoicesOptions(provider))
      return voices.map(voice => ({
        id: voice.id,
        name: voice.name,
        provider: 'volcano-engine',
        previewURL: voice.preview_audio_url,
        languages: voice.languages,
        gender: voice.labels?.gender,
      }))
    },
  },
})
