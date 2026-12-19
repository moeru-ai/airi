import type { VoiceInfo } from '../../../types'

import { errorMessageFrom } from '@moeru/std'
import { createOpenAI } from '@xsai-ext/providers/create'
import { z } from 'zod'

import { defineProvider } from '../../registry'

const DEFAULT_BASE_URL = 'https://api.boson.ai/v1/'

/** The start of each speech model ID. `GET models` also lists the models of other tasks. */
const SPEECH_MODEL_PREFIX = 'higgs-tts-'

const configSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default(DEFAULT_BASE_URL),
})

type Config = z.input<typeof configSchema>

/** The body of a failed request. It has the OpenAI error shape. */
interface ErrorBody {
  error?: { message?: string }
}

/** An entry of `GET models`. */
interface ModelEntry {
  id?: string
}

/**
 * An entry of `GET audio/voices`. The API lists the preset voices and the
 * voices that the account cloned. A preset voice has `is_public: true`.
 */
interface VoiceEntry {
  voice_id?: string
  title?: string | null
  is_public?: boolean
}

/**
 * How the API answered a list request. A rejected key and a failed request
 * stay apart, because only a rejected key says anything about the credentials.
 */
type ListOutcome<T>
  = | { kind: 'ok', entries: T[] }
    | { kind: 'rejected', reason: string }
    | { kind: 'failed', reason: string }

/**
 * Normalizes the base URL so that a relative path resolves below it.
 *
 * @example
 * normalizeBaseUrl('https://api.boson.ai/v1')
 * // => 'https://api.boson.ai/v1/'
 */
function normalizeBaseUrl(baseUrl: string | undefined) {
  const value = baseUrl?.trim() || DEFAULT_BASE_URL
  return value.endsWith('/') ? value : `${value}/`
}

/** The API message from a failed response, or the HTTP status when the body has none. */
async function readRefusal(response: Response): Promise<string> {
  const status = `Boson AI request failed: ${response.status} ${response.statusText}`.trim()

  try {
    const body = await response.json() as ErrorBody
    return body.error?.message || status
  }
  catch {
    return status
  }
}

/** Reads the `data` entries of a list endpoint, for example `models` or `audio/voices`. */
async function requestList<T>(config: Config, path: string, signal?: AbortSignal): Promise<ListOutcome<T>> {
  const apiKey = config.apiKey?.trim()
  if (!apiKey)
    return { kind: 'rejected', reason: 'API key is required.' }

  let response: Response
  try {
    response = await fetch(new URL(path, normalizeBaseUrl(config.baseUrl)), {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    })
  }
  catch (error) {
    // An aborted request has no answer. The caller must not read it as a
    // failed request.
    if (signal?.aborted)
      throw error

    return { kind: 'failed', reason: `Cannot reach Boson AI: ${errorMessageFrom(error) ?? 'Unknown error'}` }
  }

  // Only an authentication failure says that the key is wrong. A rate limit
  // or a server error says nothing about the credentials, and it can end.
  if (response.status === 401 || response.status === 403)
    return { kind: 'rejected', reason: await readRefusal(response) }

  if (!response.ok)
    return { kind: 'failed', reason: await readRefusal(response) }

  try {
    const payload = await response.json() as { data?: T[] }
    return { kind: 'ok', entries: payload.data ?? [] }
  }
  catch {
    return { kind: 'failed', reason: 'Boson AI sent a list that is not JSON.' }
  }
}

/** Reads the entries of a list endpoint. A failed request throws the reason. */
async function readList<T>(config: Config, path: string, signal?: AbortSignal): Promise<T[]> {
  const outcome = await requestList<T>(config, path, signal)
  if (outcome.kind !== 'ok')
    throw new Error(outcome.reason)

  return outcome.entries
}

/**
 * Reads the version numbers that follow the prefix of a speech model ID. An ID
 * without a version gives an empty list.
 *
 * @example
 * speechModelVersion('higgs-tts-3.1')
 * // => [3, 1]
 * speechModelVersion('higgs-tts-v3')
 * // => [3]
 */
function speechModelVersion(id: string): number[] {
  const version = id.slice(SPEECH_MODEL_PREFIX.length).match(/^v?(\d+(?:\.\d+)*)/)?.[1]
  return version ? version.split('.').map(Number) : []
}

/** Puts the higher version first. Models with the same version sort by ID. */
function compareSpeechModels(left: string, right: string) {
  const leftVersion = speechModelVersion(left)
  const rightVersion = speechModelVersion(right)

  for (let index = 0; index < Math.max(leftVersion.length, rightVersion.length); index++) {
    const difference = (rightVersion[index] ?? -1) - (leftVersion[index] ?? -1)
    if (difference !== 0)
      return difference
  }

  if (left === right)
    return 0

  return left < right ? -1 : 1
}

/** Reads the speech model IDs from `GET models`, with the highest version first. */
async function readSpeechModels(config: Config, signal?: AbortSignal): Promise<string[]> {
  const ids = (await readList<ModelEntry>(config, 'models', signal))
    .map(entry => entry.id)
    .filter((id): id is string => !!id?.startsWith(SPEECH_MODEL_PREFIX))

  // The API can list one model two times.
  return [...new Set(ids)].sort(compareSpeechModels)
}

/**
 * Reads the voices of each speech model from `GET audio/voices?model=`. The
 * models do not have the same voices, so each voice names its models.
 *
 * The voices of the account come first, and the preset voices follow them.
 */
async function readVoices(config: Config, signal?: AbortSignal): Promise<VoiceInfo[]> {
  const models = await readSpeechModels(config, signal)
  const lists = await Promise.all(models.map(async model => ({
    model,
    entries: await readList<VoiceEntry>(config, `audio/voices?model=${encodeURIComponent(model)}`, signal),
  })))

  const voices = new Map<string, { entry: VoiceEntry, models: string[] }>()
  for (const { model, entries } of lists) {
    for (const entry of entries) {
      if (!entry.voice_id)
        continue

      const known = voices.get(entry.voice_id)
      if (known)
        known.models.push(model)
      else
        voices.set(entry.voice_id, { entry, models: [model] })
    }
  }

  const merged = [...voices.values()]

  return [...merged.filter(voice => !voice.entry.is_public), ...merged.filter(voice => voice.entry.is_public)]
    .map(({ entry, models }) => ({
      id: entry.voice_id as string,
      name: entry.title || entry.voice_id as string,
      provider: 'boson-ai-speech',
      languages: [],
      compatibleModels: models,
    }))
}

/**
 * The Higgs TTS models of Boson AI. The API accepts the OpenAI `audio/speech`
 * request, so the OpenAI client sends the synthesis call.
 */
export const providerBosonAISpeech = defineProvider<Config, 'boson-ai-speech'>({
  id: 'boson-ai-speech',
  name: 'Boson AI',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.boson-ai-speech.title'),
  description: 'boson.ai',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.boson-ai-speech.description'),
  tasks: ['text-to-speech'],
  icon: 'i-solar:soundwave-bold-duotone',
  createProviderConfig: () => configSchema,
  createProvider(config) {
    const provider = createOpenAI(config.apiKey.trim(), normalizeBaseUrl(config.baseUrl))

    return {
      speech: (model: string) => ({
        ...provider.speech(model),
        // The shared generator reports a failed request with the raw JSON
        // body. The API message names the cause, for example an unknown voice
        // or an account with no credit, so the user reads that message.
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await fetch(input, init)
          if (!response.ok)
            throw new Error(await readRefusal(response))

          return response
        },
      }),
    }
  },
  validationRequiredWhen: config => Boolean(config.apiKey?.trim()),
  validators: {
    validateConfig: [
      ({ t }) => ({
        id: 'boson-ai-speech:check-config',
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config) => {
          const errors: Array<{ error: unknown }> = []

          if (!config.apiKey?.trim()) {
            errors.push({ error: new Error('API key is required.') })
          }
          else {
            // A nonempty key is a supplied key, not an authenticated one.
            const outcome = await requestList<VoiceEntry>(config, 'audio/voices')
            if (outcome.kind === 'rejected')
              errors.push({ error: new Error(outcome.reason) })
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
  },
  extraMethods: {
    listModels: async (config) => {
      // A provider without a key has no model list to ask for.
      if (!config.apiKey?.trim())
        return []

      return (await readSpeechModels(config)).map(id => ({
        id,
        name: id,
        provider: 'boson-ai-speech',
        description: '',
        contextLength: 0,
        deprecated: false,
      }))
    },
    // The voice list belongs to the account, so the key is a discovery input.
    voiceCatalogConfig: ({ apiKey, baseUrl }) => ({ apiKey, baseUrl }),
    // The API owns the voice list. A failed request reaches the user as an
    // error, because an empty selector does not name the cause.
    listVoices: async (config, _provider, _model, signal) => await readVoices(config, signal),
  },
})
