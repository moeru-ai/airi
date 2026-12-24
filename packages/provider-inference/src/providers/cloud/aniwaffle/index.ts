import type { SpeechProvider } from '../../../types'

import { errorMessageFrom } from '@moeru/std'
import { speech } from '@xsai/audio'
import { z } from 'zod'

import { defineProvider } from '../../registry'

const DEFAULT_BASE_URL = 'https://aniwaffle.com/v1/'

const aniwaffleConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default(DEFAULT_BASE_URL),
})

type AniwaffleConfig = z.input<typeof aniwaffleConfigSchema>

function normalizeBaseUrl(baseUrl: string | undefined) {
  const value = baseUrl?.trim() || DEFAULT_BASE_URL
  return value.endsWith('/') ? value : `${value}/`
}

/**
 * Reads a JSON resource of the Aniwaffle API.
 * The API puts the reason for a refusal in `detail`, for example for a rejected key.
 */
async function getAniwaffleJson<T>(config: AniwaffleConfig, path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(new URL(path, normalizeBaseUrl(config.baseUrl)), {
    headers: { Authorization: `Bearer ${config.apiKey?.trim() ?? ''}` },
    signal,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { detail?: string } | null
    throw new Error(body?.detail || `Aniwaffle request failed: ${response.status} ${response.statusText}`)
  }

  return await response.json() as T
}

export const providerAniwaffle = defineProvider<AniwaffleConfig, 'aniwaffle'>({
  id: 'aniwaffle',
  name: 'Aniwaffle',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.aniwaffle.title'),
  description: 'aniwaffle.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.aniwaffle.description'),
  tasks: ['text-to-speech'],
  icon: 'i-solar:soundwave-bold-duotone',
  createProviderConfig: () => aniwaffleConfigSchema,
  // `POST /v1/audio/speech` takes the OpenAI speech body and returns a 48 kHz WAV.
  createProvider: (config): SpeechProvider => ({
    speech(model) {
      const synthesize = speech({
        apiKey: config.apiKey.trim(),
        baseURL: normalizeBaseUrl(config.baseUrl),
        model,
      })
      return options => synthesize({
        ...options,
        providerOptions: { speech: { ...options.providerOptions?.speech, outputFormat: 'wav' } },
      })
    },
  }),
  validationRequiredWhen: config => Boolean(config.apiKey?.trim()),
  validators: {
    validateConfig: [
      ({ t }) => ({
        id: 'aniwaffle:check-config',
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config) => {
          const errors: Array<{ error: unknown }> = []
          if (!config.apiKey?.trim()) {
            errors.push({ error: new Error('API key is required.') })
          }
          else {
            // A nonempty key is not an accepted key. The voice list is the cheapest call that checks it.
            await getAniwaffleJson(config, 'voices').catch(error => errors.push({ error }))
          }

          return {
            errors,
            reason: errors.map(item => errorMessageFrom(item.error) ?? 'Unknown error.').join(', '),
            reasonKey: '',
            valid: errors.length === 0,
          }
        },
      }),
    ],
  },
  extraMethods: {
    listModels: async (config) => {
      const { models } = await getAniwaffleJson<{ models: Array<{ id: string, name: string, description?: string }> }>(config, 'models')
      return models.map(model => ({
        id: model.id,
        name: model.name,
        provider: 'aniwaffle',
        description: model.description,
        contextLength: 0,
        deprecated: false,
      }))
    },
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    // Every Waffle voice works with every Waffle model, so one catalog serves all models.
    listVoices: async (config, _provider, _model, signal) => {
      const { voices } = await getAniwaffleJson<{ voices: Array<{ id: string, name: string, output_formats?: string[] | null }> }>(config, 'voices', signal)
      // A workspace can also list voices of other suppliers. A voice that works with Waffle has both formats.
      const waffleVoices = voices.filter(({ output_formats: formats }) =>
        !formats || (formats.includes('pcm_24000') && formats.includes('pcm_48000')))
      return waffleVoices.map(voice => ({
        id: voice.id,
        name: voice.name,
        provider: 'aniwaffle',
        languages: [],
      }))
    },
  },
})
