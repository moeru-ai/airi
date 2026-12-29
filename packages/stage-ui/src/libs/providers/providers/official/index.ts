import type { TranscriptionModel } from '@xsai/audio'

import type { ModelInfo, ProviderModelCatalog, VoiceInfo } from '../../types'

import { generationProtocolOptions, openAIProtocols } from '@proj-airi/provider-inference'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { array, object, parse, string } from 'valibot'
import { z } from 'zod'

import { authedFetch } from '../../../../libs/auth-fetch'
import { SERVER_URL } from '../../../../libs/server'
import { defineProvider } from '../registry'
import { OFFICIAL_CHAT_MODEL_ID, OFFICIAL_CHAT_PROVIDER_ID, OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID, OFFICIAL_TRANSCRIPTION_PROVIDER_ID } from './constants'
import { createOfficialAudioProvider, createOfficialOpenAIProvider, OFFICIAL_ICON, withCredentials } from './shared'

export { OFFICIAL_CHAT_PROVIDER_ID, OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID, OFFICIAL_TRANSCRIPTION_PROVIDER_ID, OFFICIAL_VISION_PROVIDER_ID, OFFICIAL_VOICE_PACK_MODEL_ID } from './constants'

const officialConfigSchema = z.object({})
const officialChatConfigSchema = z.object({
  api: z.enum(openAIProtocols.supportedProtocols).default(openAIProtocols.defaultProtocol),
})

type OfficialChatConfig = z.input<typeof officialChatConfigSchema>

/**
 * Drops transport config and unwraps a nested `extraBody` object.
 * Speech settings still carry the pre-v1 `{ extraBody: { ... } }` shape.
 * The v1 provider factory sends flat extra options as request body fields.
 */
function flattenSpeechExtraOptions(extraOptions?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!extraOptions)
    return undefined

  const { apiKey: _apiKey, baseUrl: _baseUrl, baseURL: _baseURL, extraBody, ...rest } = extraOptions
  const nested = extraBody && typeof extraBody === 'object' && !Array.isArray(extraBody)
    ? extraBody as Record<string, unknown>
    : {}
  return { ...rest, ...nested }
}

async function listStreamingModelCatalog(): Promise<ProviderModelCatalog> {
  // Streaming TTS catalog is operator-controlled via configKV
  // (`UNSPEECH_UPSTREAM.streaming`). Wire shape uses `<backend>/<api_resource_id>`
  // (see `unspeech/docs/wire-protocols/audio-speech-stream-v1.md`); the
  // server returns whatever the operator put there, no client-side defaults.
  const res = await authedFetch(`${SERVER_URL}/api/v1/audio/models/streaming`, { headers: { Accept: 'application/json' } })
  if (!res.ok)
    throw new Error(`streaming models upstream ${res.status}: ${await res.text().catch(() => '')}`.slice(0, 256))

  const data = await res.json() as {
    available: boolean
    models: { id: string, name?: string, description?: string }[]
    default: string | null
  }

  return {
    available: data.available,
    defaultModel: data.default ?? null,
    models: data.models.map(m => ({
      id: m.id,
      name: m.name ?? m.id,
      provider: OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
      description: m.description,
    })),
  }
}

export const providerOfficialChat = defineProvider<OfficialChatConfig, typeof OFFICIAL_CHAT_PROVIDER_ID>({
  id: OFFICIAL_CHAT_PROVIDER_ID,
  order: -1,
  name: 'Official Provider',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.official.title'),
  description: 'Official AI provider by AIRI.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.official.description'),
  tasks: ['text-generation'],
  icon: OFFICIAL_ICON,
  requiresCredentials: false,
  configuredBy: 'authentication',
  capabilities: { chat: { generation: openAIProtocols } },

  createProviderConfig: ({ t }) => officialChatConfigSchema.extend({
    api: officialChatConfigSchema.shape.api.meta({
      type: 'select',
      options: generationProtocolOptions(openAIProtocols),
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.description'),
    }),
  }),
  createProvider(config) {
    const protocol = config.api ?? openAIProtocols.defaultProtocol
    return createOfficialOpenAIProvider({
      protocol,
      webSearch: () => !isCustomProvidersDisabled() && protocol === 'responses',
    })
  },

  validationRequiredWhen: () => false,

  extraMethods: {
    listModels: async (_config, _provider, context) => {
      const automatic = {
        id: OFFICIAL_CHAT_MODEL_ID,
        name: 'Auto',
        provider: OFFICIAL_CHAT_PROVIDER_ID,
        description: 'Automatically routed by AI Gateway',
      }
      // Steam transcribes locally. Its chat and vision pages share this list.
      if (isCustomProvidersDisabled())
        return [automatic]
      return [
        automatic,
        {
          id: 'asr-rewrite',
          name: context?.t('settings.pages.providers.provider.official.models.asr-rewrite') ?? 'Transcript rewrite',
          provider: OFFICIAL_CHAT_PROVIDER_ID,
          description: 'Rewrites voice transcripts. Routed by AI Gateway',
        },
      ]
    },
  },
})

const transcriptionModelsResponseSchema = object({
  records: array(object({
    id: string(),
    name: string(),
  })),
})

/**
 * Lists the official ASR models that the server offers.
 *
 * Returns:
 * - `available: false` when the operator delisted every model. The client then hides the provider.
 */
async function listTranscriptionModelCatalog(): Promise<ProviderModelCatalog> {
  const res = await authedFetch(`${SERVER_URL}/api/v1/audio/transcriptions/models`, { headers: { Accept: 'application/json' } })
  if (!res.ok)
    throw new Error(`transcription models upstream ${res.status}: ${await res.text().catch(() => '')}`.slice(0, 256))

  const { records } = parse(transcriptionModelsResponseSchema, await res.json())
  return {
    available: records.length > 0,
    defaultModel: records[0]?.id ?? null,
    models: records.map(record => ({
      id: record.id,
      name: record.name,
      provider: OFFICIAL_TRANSCRIPTION_PROVIDER_ID,
    })),
  }
}

export const providerOfficialSpeech = defineProvider({
  id: OFFICIAL_SPEECH_PROVIDER_ID,
  order: -1,
  name: 'Official Speech Provider',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.official.speech-title'),
  description: 'Official text-to-speech provider by AIRI.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.official.speech-description'),
  tasks: ['text-to-speech'],
  icon: OFFICIAL_ICON,
  requiresCredentials: false,
  configuredBy: 'authentication',
  capabilities: {
    speech: { transport: 'rest', voicesByModel: true },
  },
  createProviderConfig: () => officialConfigSchema,
  createProvider(_config) {
    const provider = createOfficialAudioProvider()
    return {
      speech: (model: string, extraOptions?: Record<string, unknown>) => provider.speech(model, flattenSpeechExtraOptions(extraOptions)),
    }
  },
  validationRequiredWhen: () => false,
  extraMethods: {
    listModelCatalog: async (): Promise<ProviderModelCatalog> => {
      const res = await authedFetch(`${SERVER_URL}/api/v1/audio/models`, { headers: { Accept: 'application/json' } })
      if (!res.ok)
        throw new Error(`audio models upstream ${res.status}: ${await res.text().catch(() => '')}`.slice(0, 256))

      const data = await res.json() as { models?: { id: string, name: string, description?: string, costMultiplier?: number }[], default?: string | null }
      if (!Array.isArray(data.models))
        throw new Error('audio models upstream returned malformed body')

      // Replicate the server default with its models so a new leader can select it.
      return {
        defaultModel: typeof data.default === 'string' && data.default.length > 0 ? data.default : null,
        models: data.models.map(m => ({
          id: m.id,
          name: m.name,
          description: m.description,
          costMultiplier: m.costMultiplier,
          provider: OFFICIAL_SPEECH_PROVIDER_ID,
        })),
      }
    },
    voiceCatalogConfig: () => ({}),
    listVoices: async (_config, _provider, model, signal): Promise<VoiceInfo[]> => {
      // Voice catalogs are model-scoped on the server side. Pass the active
      // model through so Azure / cosyvoice / future provider voices route to
      // the right adapter. If model discovery has not completed yet, keep the
      // legacy `auto` request as a startup fallback.
      const target = model && model.length > 0 ? model : 'auto'
      const url = new URL(`${SERVER_URL}/api/v1/audio/voices`)
      url.searchParams.set('model', target)
      const res = await authedFetch(url.toString(), { headers: { Accept: 'application/json' }, signal })
      if (!res.ok)
        throw new Error(`audio voices upstream ${res.status}: ${await res.text().catch(() => '')}`.slice(0, 256))

      // Shape aligned with unspeech's types.ListVoicesResponse, plus the
      // `recommended` field our server injects from configKV DEFAULT_TTS_VOICES.
      // https://github.com/moeru-ai/unspeech/blob/main/pkg/backend/types/voices.go
      const data = await res.json() as {
        voices?: {
          id: string
          name: string
          description?: string
          cost_multiplier?: number
          labels?: Record<string, unknown>
          tags?: string[]
          languages?: { code: string, title: string }[]
          compatible_models?: string[]
          preview_audio_url?: string
        }[]
        recommended?: Record<string, string>
      }

      // An aborted response must not replace the current session's recommendations.
      signal?.throwIfAborted()
      if (!Array.isArray(data.voices))
        throw new Error('audio voices upstream returned malformed body')

      return data.voices.map((v) => {
        // unspeech surfaces gender inside labels rather than as a top-level field.
        const rawGender = typeof v.labels?.gender === 'string' ? (v.labels.gender as string) : undefined
        return {
          // Keep recommendations in the response so stale catalogs cannot mutate
          // a separate cache, and synchronized windows retain the same metadata.
          recommendedFor: Object.entries(data.recommended ?? {}).filter(([, id]) => id === v.id).map(([locale]) => locale),
          id: v.id,
          name: v.name,
          provider: OFFICIAL_SPEECH_PROVIDER_ID,
          description: v.description || undefined,
          costMultiplier: v.cost_multiplier,
          gender: rawGender?.toLowerCase() || undefined,
          previewURL: v.preview_audio_url || undefined,
          // NOTICE: deliberately dropping `compatible_models`. The official
          // provider resolves voices through the server's /audio/voices?model=
          // endpoint, which already returns only voices valid for the active
          // model. Re-applying the client-side filter on top can zero out the
          // list when upstream compatibility ids differ from AIRI's router ids.
          // See packages/stage-pages/.../speech.vue filter predicate.
          languages: Array.isArray(v.languages) ? v.languages : [],
        }
      })
    },
  },
})

/**
 * Streaming sibling of {@link providerOfficialSpeech}. Same auth and voice
 * catalog as the HTTP TTS provider, but speech synthesis goes through the
 * `/api/v1/audio/speech/ws` proxy (server bridges to unspeech bidirectional
 * upstream — Volcengine v3 today). The pipeline consumer (Stage.vue) detects
 * this provider id and dispatches to `streamingSynthesize` instead of
 * `generateSpeech`.
 *
 * The `createProvider` hook still returns a REST speech model factory so
 * that preview code paths (REST `/v1/audio/speech` fallback when the ws
 * path errors out) keep working without a separate provider instance.
 */
export const providerOfficialSpeechStreaming = defineProvider({
  id: OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
  order: -1,
  name: 'Official Streaming Speech Provider',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.official.speech-streaming-title'),
  description: 'Official streaming text-to-speech provider by AIRI (low-latency bidirectional WebSocket).',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.official.speech-streaming-description'),
  tasks: ['text-to-speech'],
  icon: OFFICIAL_ICON,
  requiresCredentials: false,
  configuredBy: 'authentication',
  // The speech adapter selects the WebSocket transport from this capability.
  capabilities: {
    speech: { transport: 'bidirectional-ws', voicesByModel: true },
  },
  createProviderConfig: () => officialConfigSchema,
  createProvider(_config) {
    // Same audio-scoped baseURL as the HTTP speech provider. The streaming
    // provider usually goes through `streamingSynthesize`, but settings
    // previews still use the v1 `.speech()` model factory so manual preview
    // analytics must be able to pass extra request body fields through.
    const provider = createOfficialAudioProvider()
    return {
      speech: (model: string, extraOptions?: Record<string, unknown>) => provider.speech(model, flattenSpeechExtraOptions(extraOptions)),
    }
  },
  validationRequiredWhen: () => false,
  extraMethods: {
    listModelCatalog: listStreamingModelCatalog,
    listModels: async () => (await listStreamingModelCatalog()).models,
    voiceCatalogConfig: () => ({}),
    listVoices: async (_config, _provider, model, signal): Promise<VoiceInfo[]> => {
      // Streaming voices live behind a dedicated endpoint
      // (`/audio/voices/streaming`) because they come from the
      // `UNSPEECH_UPSTREAM.streaming` configKV subtree rather than the HTTP TTS
      // `?model=...` lookup. The server proxies to unspeech's
      // `/api/voices?provider=volcengine`, which ships an embed-time
      // catalogue without requiring credentials.
      //
      // `model` here is the unspeech-routed id (e.g. `volcengine/seed-tts-2.0`).
      // unspeech expects the bare `api_resource_id` for its filter, so we
      // strip the backend prefix before forwarding.
      const apiResourceId = model?.includes('/') ? model.split('/', 2)[1] : model
      const voicesURL = new URL(`${SERVER_URL}/api/v1/audio/voices/streaming`)
      if (apiResourceId)
        voicesURL.searchParams.set('model', apiResourceId)
      const res = await authedFetch(
        voicesURL.toString(),
        { headers: { Accept: 'application/json' }, signal },
      )
      if (!res.ok)
        throw new Error(`streaming voices upstream ${res.status}: ${await res.text().catch(() => '')}`.slice(0, 256))

      const data = await res.json() as {
        voices?: {
          id: string
          name: string
          description?: string
          labels?: Record<string, unknown>
          languages?: { code: string, title: string }[]
          preview_audio_url?: string
        }[]
        recommended?: Record<string, string>
      }

      // An aborted response must not replace the current session's recommendations.
      signal?.throwIfAborted()
      if (!Array.isArray(data.voices))
        throw new Error('streaming voices upstream returned malformed body')

      return data.voices.map((v) => {
        const rawGender = typeof v.labels?.gender === 'string' ? (v.labels.gender as string) : undefined
        return {
          // Keep recommendations in the response so stale catalogs cannot mutate
          // a separate cache, and synchronized windows retain the same metadata.
          recommendedFor: Object.entries(data.recommended ?? {}).filter(([, id]) => id === v.id).map(([locale]) => locale),
          id: v.id,
          name: v.name,
          provider: OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
          description: v.description || undefined,
          gender: rawGender?.toLowerCase() || undefined,
          previewURL: v.preview_audio_url || undefined,
          languages: Array.isArray(v.languages) ? v.languages : [],
        }
      })
    },
  },
})

export const providerOfficialTranscription = defineProvider({
  id: OFFICIAL_TRANSCRIPTION_PROVIDER_ID,
  order: -1,
  name: 'Official Transcription Provider',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.official.transcription-title'),
  description: 'Official realtime speech-to-text provider by AIRI.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.official.transcription-description'),
  tasks: ['speech-to-text', 'automatic-speech-recognition', 'asr', 'stt', 'streaming-transcription'],
  icon: OFFICIAL_ICON,
  requiresCredentials: false,
  configuredBy: 'authentication',
  capabilities: {
    transcription: {
      protocol: 'http',
      generateOutput: false,
      streamOutput: true,
      streamInput: true,
    },
  },
  createProviderConfig: () => officialConfigSchema,
  createProvider(_config) {
    return {
      // TODO: Replace the augmented legacy stream props with a native v1 TranscriptionModel once Hearing consumes TranscriptionModel streams directly.
      transcription: (model: string) => {
        // The stream body is raw audio, so the model alias travels in the query.
        const baseURL = new URL(`${SERVER_URL}/api/v1/audio/transcriptions/stream`)
        if (model)
          baseURL.searchParams.set('model', model)
        const transcriptionModel: TranscriptionModel = async () => {
          throw new Error('Official transcription requires the streaming Hearing executor.')
        }
        return Object.assign(transcriptionModel, {
          baseURL,
          fetch: withCredentials(),
          model,
        })
      },
    }
  },
  validationRequiredWhen: () => false,
  extraMethods: {
    listModelCatalog: listTranscriptionModelCatalog,
    listModels: async (): Promise<ModelInfo[]> => (await listTranscriptionModelCatalog()).models,
  },
})

const LOCALE_SEPARATOR_RE = /[-_]/

function languagePrefix(locale: string): string {
  return locale.split(LOCALE_SEPARATOR_RE)[0].toLowerCase()
}

// Pick a locale from available voice locales that best matches the UI locale:
// exact match → language-subtag prefix match → en-US → first available.
function pickLocaleForUi(uiLocale: string, available: string[]): string {
  if (!available.length)
    return ''
  if (available.includes(uiLocale))
    return uiLocale
  const uiPrefix = languagePrefix(uiLocale)
  const prefixMatch = available.find(c => languagePrefix(c) === uiPrefix)
  if (prefixMatch)
    return prefixMatch
  return available.find(c => c === 'en-US') || available.find(c => c.toLowerCase().startsWith('en')) || available[0]
}

// Look up the recommended voice id for a locale: exact match first, then
// language-subtag prefix match. Returns undefined when nothing matches.
function lookupRecommendedVoiceId(locale: string, map: Record<string, string>): string | undefined {
  if (map[locale])
    return map[locale]

  const prefix = languagePrefix(locale)
  for (const [code, voiceId] of Object.entries(map)) {
    if (languagePrefix(code) === prefix)
      return voiceId
  }
  return undefined
}

function findRecommendedVoice(voices: VoiceInfo[], recommendedMap: Record<string, string>): VoiceInfo | undefined {
  const seen = new Set<string>()
  for (const voiceId of Object.values(recommendedMap)) {
    if (seen.has(voiceId))
      continue
    seen.add(voiceId)
    const voice = voices.find(v => v.id === voiceId)
    if (voice)
      return voice
  }
  return undefined
}

const AUTO_PICK_PROVIDER_IDS = new Set([OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID])

/** Whether the speech store picks a voice for this provider, after its voice catalog loads. */
export function picksSpeechVoiceAutomatically(providerId: string) {
  return AUTO_PICK_PROVIDER_IDS.has(providerId)
}

// NOTICE: Only the official speech providers (HTTP + streaming) auto-configure
// a default voice after login. Third-party providers leave voice selection to
// the user. The target locale is derived from the UI locale on each run — we
// don't persist it, since that was the root of the cross-provider filter
// drift bug.
/** Selects from the catalog and recommendations loaded in this renderer; valid selections stay unchanged. */
export function pickOfficialSpeechVoice(ctx: {
  activeSpeechProvider: string
  activeSpeechVoiceId: string
  availableVoices: Record<string, VoiceInfo[]>
  uiLocale: string
}) {
  const voices = ctx.availableVoices
  const provider = ctx.activeSpeechProvider
  if (!AUTO_PICK_PROVIDER_IDS.has(provider))
    return

  const providerVoices = voices[provider]
  if (!providerVoices?.length)
    return
  if (ctx.activeSpeechVoiceId && providerVoices.some(v => v.id === ctx.activeSpeechVoiceId))
    return

  const localeCodes = Array.from(new Set(
    providerVoices.flatMap(v => (v.languages || []).map(l => l.code).filter(Boolean)),
  )).sort()

  const targetLocale = pickLocaleForUi(ctx.uiLocale, localeCodes)

  // Pick a default voice with a layered fallback so auto-pick never dumps
  // the user into an unrelated voice (e.g. the alphabetically-first af-ZA
  // voice when nothing matches):
  //   1) server-recommended voice for the exact locale, then the same
  //      language prefix
  //   2) any other server-recommended voice for the same model
  //   3) first voice speaking the exact target locale
  //   4) any English voice (en-US, then en-*) — broadest comprehensible
  //      fallback when the user's locale has no coverage at all
  //   5) alphabetical first voice, as a last resort
  const recommendedMap = Object.fromEntries(providerVoices.flatMap(voice =>
    voice.recommendedFor?.map(locale => [locale, voice.id]) ?? [],
  ))
  const recommendedId = lookupRecommendedVoiceId(targetLocale, recommendedMap)
  const speaksLocale = (v: VoiceInfo, code: string) => (v.languages || []).some(l => l.code === code)
  const match = (recommendedId && providerVoices.find(v => v.id === recommendedId))
    || findRecommendedVoice(providerVoices, recommendedMap)
    || providerVoices.find(v => speaksLocale(v, targetLocale))
    || providerVoices.find(v => speaksLocale(v, 'en-US'))
    || providerVoices.find(v => (v.languages || []).some(l => l.code.toLowerCase().startsWith('en')))
    || providerVoices[0]
  return match?.id
}
