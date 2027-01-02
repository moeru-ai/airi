import type { SpeechModel } from '@xsai/audio'
import type { UnElevenLabsOptions } from 'unspeech'

import type { ProviderContext, SpeechProvider, VoiceInfo } from '../../../types'

import { z } from 'zod'

import { defineProvider } from '../../registry'
import { models as elevenLabsModels } from './list-models'

type ElevenLabsVoiceSettings = Partial<NonNullable<UnElevenLabsOptions['voiceSettings']>>

export interface ElevenLabsSpeechOptions {
  voiceSettings?: ElevenLabsVoiceSettings
}

/** The ElevenLabs API root. The adapter calls it directly, without the unspeech proxy. */
const ELEVENLABS_API_BASE_URL = 'https://api.elevenlabs.io/v1/'

/** Former default unspeech proxy root saved in older local configurations. */
const UNSPEECH_PROXY_BASE_URL = 'https://unspeech.hyp3r.link/v1'

/** ElevenLabs applies these values when a request names no voice settings. */
const DEFAULT_ELEVENLABS_VOICE_SETTINGS = {
  similarityBoost: 0.75,
  stability: 0.5,
} satisfies ElevenLabsVoiceSettings

interface ElevenLabsVoiceEntry {
  voice_id: string
  name: string
  description?: string | null
  preview_url?: string | null
  labels?: Record<string, string> | null
  fine_tuning?: { language?: string | null } | null
  verified_languages?: Array<{ language?: string | null, locale?: string | null }> | null
}

/**
 * Resolves the ElevenLabs API base URL without a trailing slash.
 *
 * @example
 * resolveElevenLabsBaseUrl('https://unspeech.hyp3r.link/v1/')
 * // => 'https://api.elevenlabs.io/v1'
 */
function resolveElevenLabsBaseUrl(baseUrl?: string): string {
  const normalized = baseUrl?.trim().replace(/\/+$/, '')

  // NOTICE:
  // Older local configurations saved `https://unspeech.hyp3r.link/v1/` as the default base URL.
  // Native `/text-to-speech/{voice_id}` and `/voices` paths fail on the unspeech proxy.
  // Remap that previous default to `ELEVENLABS_API_BASE_URL` while custom endpoints stay unchanged.
  // Remove after persisted ElevenLabs configurations migrate off `unspeech.hyp3r.link`.
  if (!normalized || normalized.toLowerCase() === UNSPEECH_PROXY_BASE_URL)
    return ELEVENLABS_API_BASE_URL.replace(/\/$/, '')

  return normalized
}

/** Falls back to the raw code when `Intl.DisplayNames` rejects it. */
function languageTitle(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code
  }
  catch {
    return code
  }
}

/**
 * Collects the locales of a voice. Premade voices report them in
 * `verified_languages`. Fine-tuned voices report one in `fine_tuning.language`.
 */
function resolveVoiceLanguages(entry: ElevenLabsVoiceEntry): VoiceInfo['languages'] {
  const codes = [
    ...(entry.verified_languages ?? []).map(item => item.locale || item.language),
    entry.fine_tuning?.language,
    entry.labels?.language,
  ].filter((code): code is string => !!code)

  return [...new Set(codes)].map(code => ({ code, title: languageTitle(code) }))
}

/**
 * Creates an ElevenLabs speech provider that calls the native API directly.
 *
 * The public unspeech proxy sends the requests of all users from one IP
 * address. ElevenLabs then flags Free Tier keys behind that address as unusual
 * activity and answers HTTP 401. A direct call uses the IP address of the user.
 *
 * The returned `SpeechModel` posts directly to `/text-to-speech/{voice_id}`
 * with `text`, `model_id`, and `voice_settings`.
 *
 * NOTICE: The web build depends on ElevenLabs CORS headers. As of 2026-10-06,
 * `api.elevenlabs.io` answers with `Access-Control-Allow-Origin: *`. The
 * Electron renderer does not need them.
 */
function createNativeElevenLabsProvider(
  apiKey: string,
  baseUrl?: string,
  baseVoiceSettings?: ElevenLabsVoiceSettings,
): SpeechProvider<ElevenLabsSpeechOptions | Record<string, unknown>> {
  const normalizedBaseUrl = resolveElevenLabsBaseUrl(baseUrl)

  return {
    speech: (model: string, options?: ElevenLabsSpeechOptions | Record<string, unknown>): SpeechModel => async (request) => {
      const rawVoiceSettings = options?.voiceSettings
      const requestVoiceSettings: ElevenLabsVoiceSettings | undefined
        = typeof rawVoiceSettings === 'object' && rawVoiceSettings !== null && !Array.isArray(rawVoiceSettings)
          ? rawVoiceSettings as ElevenLabsVoiceSettings
          : undefined

      // Priority: per-request options > provider settings > defaults.
      const voiceSettings = {
        stability: requestVoiceSettings?.stability ?? baseVoiceSettings?.stability ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.stability,
        similarity_boost: requestVoiceSettings?.similarityBoost ?? baseVoiceSettings?.similarityBoost ?? DEFAULT_ELEVENLABS_VOICE_SETTINGS.similarityBoost,
        style: requestVoiceSettings?.style ?? baseVoiceSettings?.style,
        use_speaker_boost: requestVoiceSettings?.useSpeakerBoost ?? baseVoiceSettings?.useSpeakerBoost,
      }

      const response = await globalThis.fetch(`${normalizedBaseUrl}/text-to-speech/${encodeURIComponent(request.voice ?? '')}`, {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'content-type': 'application/json',
          'accept': 'audio/mpeg',
        },
        body: JSON.stringify({
          text: request.input ?? '',
          model_id: model,
          voice_settings: voiceSettings,
        }),
        // The caller aborts the signal when it interrupts the speech segment.
        signal: request.signal,
      })

      if (!response.ok)
        throw new Error(`ElevenLabs speech request failed: ${response.status} ${response.statusText} ${await response.text().catch(() => '')}`.trim())

      return response
    },
  }
}

async function listNativeElevenLabsVoices(apiKey: string, baseUrl?: string, signal?: AbortSignal): Promise<VoiceInfo[]> {
  const response = await globalThis.fetch(`${resolveElevenLabsBaseUrl(baseUrl)}/voices`, {
    headers: { 'xi-api-key': apiKey },
    signal,
  })
  if (!response.ok)
    throw new Error(`ElevenLabs voices request failed: ${response.status} ${response.statusText} ${await response.text().catch(() => '')}`.trim())

  const { voices } = await response.json() as { voices?: ElevenLabsVoiceEntry[] }

  return (voices ?? []).map(voice => ({
    id: voice.voice_id,
    name: voice.name,
    provider: 'elevenlabs',
    description: voice.description ?? undefined,
    gender: voice.labels?.gender,
    previewURL: voice.preview_url ?? undefined,
    languages: resolveVoiceLanguages(voice),
  }))
}

const elevenLabsConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default(ELEVENLABS_API_BASE_URL),
  voiceSettings: z.object({
    similarityBoost: z.number().default(DEFAULT_ELEVENLABS_VOICE_SETTINGS.similarityBoost),
    stability: z.number().default(DEFAULT_ELEVENLABS_VOICE_SETTINGS.stability),
  }).default(DEFAULT_ELEVENLABS_VOICE_SETTINGS),
})

type ElevenLabsConfig = z.input<typeof elevenLabsConfigSchema>

function createElevenLabsValidators() {
  return {
    validateConfig: [
      ({ t }: ProviderContext) => ({
        id: 'elevenlabs:check-config',
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config: ElevenLabsConfig) => {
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

export const providerElevenLabs = defineProvider<ElevenLabsConfig, 'elevenlabs'>({
  id: 'elevenlabs',
  name: 'ElevenLabs',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.elevenlabs.title'),
  description: 'elevenlabs.io',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.elevenlabs.description'),
  tasks: ['text-to-speech'],
  icon: 'i-simple-icons:elevenlabs',

  createProviderConfig: ({ t }) => elevenLabsConfigSchema.extend({
    apiKey: elevenLabsConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: elevenLabsConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    // NOTICE: Calls the ElevenLabs API directly instead of the unspeech proxy. See `createNativeElevenLabsProvider`.
    return createNativeElevenLabsProvider(config.apiKey.trim(), config.baseUrl, config.voiceSettings)
  },

  validationRequiredWhen: config => Boolean(config.apiKey?.trim() && config.baseUrl?.trim()),
  validators: createElevenLabsValidators(),
  extraMethods: {
    listModels: async () => elevenLabsModels.map(model => ({
      id: model.model_id,
      name: model.name,
      provider: 'elevenlabs',
      description: model.description,
      contextLength: 0,
      deprecated: false,
    })),
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    listVoices: async (config, _provider, _model, signal) => {
      const voices = await listNativeElevenLabsVoices(config.apiKey.trim(), config.baseUrl, signal)

      // Keep the default ElevenLabs voices together at the end of the list.
      const ariaIndex = voices.findIndex(voice => voice.name.includes('Aria'))
      const billIndex = voices.findIndex(voice => voice.name.includes('Bill'))
      const startIndex = ariaIndex !== -1 ? ariaIndex : 0
      const endIndex = billIndex !== -1 ? billIndex : voices.length - 1
      const lowerIndex = Math.min(startIndex, endIndex)
      const higherIndex = Math.max(startIndex, endIndex)
      const rearrangedVoices = [
        ...voices.slice(0, lowerIndex),
        ...voices.slice(higherIndex + 1),
        ...voices.slice(lowerIndex, higherIndex + 1),
      ]

      return rearrangedVoices
    },
  },
})
