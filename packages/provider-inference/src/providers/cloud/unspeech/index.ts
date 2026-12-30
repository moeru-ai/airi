import type {
  ListVoicesOptions,
  UnAlibabaCloudOptions,
  UnDeepgramOptions,
  UnMicrosoftOptions,
  UnVolcengineOptions,
  VoiceProviderWithExtraOptions,
} from 'unspeech'

import type { ProviderContext, ProviderTranslator, SpeechProvider } from '../../../types'

import {
  createUnAlibabaCloud,
  createUnDeepgram,
  createUnMicrosoft,
  createUnVolcengine,
  listVoices,
} from 'unspeech'
import { z } from 'zod'

import { defineProvider } from '../../registry'

const unspeechConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default('https://unspeech.hyp3r.link/v1/'),
})

const microsoftSpeechConfigSchema = unspeechConfigSchema.extend({
  region: z.string().optional(),
})

/**
 * Model Studio regions. An API key works only in its own region, and the
 * international console issues Singapore keys.
 *
 * @see https://www.alibabacloud.com/help/en/model-studio/cosyvoice-websocket-api
 */
const alibabaRegions = ['cn-beijing', 'ap-southeast-1'] as const

const alibabaSpeechConfigSchema = unspeechConfigSchema.extend({
  region: z.enum(alibabaRegions).default('cn-beijing'),
})

const volcengineSpeechConfigSchema = unspeechConfigSchema.extend({
  app: z.object({ appId: z.string() }),
})

type UnspeechConfig = z.input<typeof unspeechConfigSchema>
type MicrosoftSpeechConfig = z.input<typeof microsoftSpeechConfigSchema>
type AlibabaSpeechConfig = z.input<typeof alibabaSpeechConfigSchema>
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
  createProvider: (config) => {
    const provider = createUnDeepgram(config.apiKey.trim(), config.baseUrl?.trim() ?? '')
    return provider as typeof provider & SpeechProvider
  },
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

export const providerMicrosoftSpeech = defineProvider<MicrosoftSpeechConfig, 'microsoft-speech'>({
  id: 'microsoft-speech',
  name: 'Microsoft / Azure Speech',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.microsoft-speech.title'),
  description: 'speech.microsoft.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.microsoft-speech.description'),
  tasks: ['text-to-speech'],
  iconColor: 'i-lobe-icons:microsoft',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(microsoftSpeechConfigSchema, t),
  createProvider: (config) => {
    const provider = createUnMicrosoft(config.apiKey.trim(), config.baseUrl?.trim() ?? '')
    return provider as typeof provider & SpeechProvider
  },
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

export const providerAlibabaCloudModelStudio = defineProvider<AlibabaSpeechConfig, 'alibaba-cloud-model-studio'>({
  id: 'alibaba-cloud-model-studio',
  name: 'Alibaba Cloud Model Studio',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.alibaba-cloud-model-studio.title'),
  description: 'bailian.console.aliyun.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.alibaba-cloud-model-studio.description'),
  tasks: ['text-to-speech'],
  iconColor: 'i-lobe-icons:alibabacloud',
  createProviderConfig: ({ t }) => createUnspeechConfigSchema(unspeechConfigSchema, t).extend({
    region: alibabaSpeechConfigSchema.shape.region.meta({
      type: 'select',
      options: alibabaRegions.map(region => ({
        label: t(`settings.pages.providers.provider.alibaba-cloud-model-studio.fields.field.region.options.${region}`),
        value: region,
      })),
      labelLocalized: t('settings.pages.providers.provider.alibaba-cloud-model-studio.fields.field.region.label'),
      descriptionLocalized: t('settings.pages.providers.provider.alibaba-cloud-model-studio.fields.field.region.description'),
    }),
  }),
  createProvider: (config) => {
    const provider = createUnAlibabaCloud(config.apiKey.trim(), config.baseUrl?.trim() ?? '')
    const region = config.region ?? 'cn-beijing'

    // Every speech request carries the configured region.
    return {
      ...provider,
      // The SDK types models as `cosyvoice-*`, and listModels returns only such ids.
      speech: (model: string, options?: UnAlibabaCloudOptions) => provider.speech(model as Parameters<typeof provider.speech>[0], { ...options, region }),
    } satisfies SpeechProvider<UnAlibabaCloudOptions>
  },
  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createUnspeechValidators('alibaba-cloud-model-studio'),
  extraMethods: {
    // Singapore offers only the cosyvoice-v3 models.
    // https://help.aliyun.com/zh/model-studio/cosyvoice-voice-list
    listModels: async config => [
      { id: 'cosyvoice-v3-flash', name: 'CosyVoice v3 Flash', provider: 'alibaba-cloud-model-studio', description: '', deprecated: false },
      { id: 'cosyvoice-v3-plus', name: 'CosyVoice v3 Plus', provider: 'alibaba-cloud-model-studio', description: '', deprecated: false },
      ...(config.region === 'ap-southeast-1'
        ? []
        : [{ id: 'cosyvoice-v2', name: 'CosyVoice v2', provider: 'alibaba-cloud-model-studio', description: '', deprecated: false }]),
    ],
    voiceCatalogConfig: ({ apiKey, baseUrl, region }) => ({ apiKey, baseUrl, region }),
    listVoices: async (config) => {
      const provider = createUnAlibabaCloud(config.apiKey.trim(), config.baseUrl?.trim() ?? '') as VoiceProviderWithExtraOptions<UnAlibabaCloudOptions>
      const voices = await listVoices(toListVoicesOptions(provider, { region: config.region ?? 'cn-beijing' }))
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
  createProvider: (config) => {
    const provider = createUnVolcengine(config.apiKey.trim(), config.baseUrl?.trim() ?? '')
    return provider as typeof provider & SpeechProvider
  },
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
