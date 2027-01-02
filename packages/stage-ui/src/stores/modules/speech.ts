import type { SpeechOutput, TurnRef } from '@proj-airi/core-agent'
import type { SpeechProvider } from '@proj-airi/provider-inference'
import type { SpeechModelOptions } from '@xsai/audio'
import type {} from 'pinia-plugin-synced'

import type { AiriExtension } from '../../types/airiCard'
import type { VoiceCatalogConfiguration, VoiceCatalogIdentity, VoiceInfo } from '../providers/provider'

import { errorMessageFrom } from '@moeru/std'
import { decodePcm16, detectEncodedAudio, ENCODED_AUDIO_HEADER_BYTES, readHead, toWavFromPCM16 } from '@proj-airi/audio/encoding'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { refManualReset } from '@vueuse/core'
import { generateSpeech, streamSpeech as streamSpeechResponse } from '@xsai/audio'
import { XSAIError } from '@xsai/shared'
import { isEqual } from 'es-toolkit'
import { defineStore, getActivePinia, storeToRefs } from 'pinia'
import { computed, hasInjectionContext, inject, onScopeDispose, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toXml } from 'xast-util-to-xml'
import { x } from 'xastscript'

import { injectKeyPiniaSynced } from '../../libs/pinia/synced-context'
import { getDefinedProvider } from '../../libs/providers/providers'
import { OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID, pickOfficialSpeechVoice, picksSpeechVoiceAutomatically } from '../../libs/providers/providers/official'
import { streamSpeech } from '../../libs/speech/streaming-pipeline'
import { createSpeechAudioCacheKey, SpeechAudioCache } from '../../services/speech/audio-cache'
import { useProviderConfigStore } from '../providers/config'
import { useProviderStore } from '../providers/provider'

// The settings that this module reads and writes.
defineProfileSetting('speech', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('speech', 'active-provider', { syncGroup: 'preferences' })
defineProfileSetting('speech', 'active-model', { syncGroup: 'preferences' })
defineProfileSetting('speech', 'voice', { syncGroup: 'preferences' })
defineProfileSetting('speech', 'pitch', { syncGroup: 'preferences' })
defineProfileSetting('speech', 'rate', { syncGroup: 'preferences' })
defineProfileSetting('speech', 'ssml-enabled', { syncGroup: 'preferences' })

export function toSignedPercent(value: number): string {
  if (value > 0)
    return `+${value}%`
  if (value < 0)
    return `-${Math.abs(value)}%`
  return '0%'
}

/** The OpenAI speech API returns `pcm` audio as mono 16-bit samples at 24 kHz. */
const OPENAI_PCM_SAMPLE_RATE = 24000
const WAV_CONTENT_TYPE_RE = /audio\/(?:x-wav|vnd\.wave|wav|wave)\b/i

function resolvePcmSampleRate(config: Record<string, unknown>): number {
  const value = config.pcmSampleRate
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : OPENAI_PCM_SAMPLE_RATE
}

/** A field that a speech selection needs before it can speak. */
export type MissingSpeechField = 'model' | 'voice'

/**
 * Resolves the model and the voice that a speech selection speaks with.
 * The provider config can supply them, for example for an OpenAI-compatible provider.
 * A streaming provider needs a model with a resource path. Without one, it uses `defaultModel`, the default model of the provider.
 */
function resolveSpeechSelection(selection: AiriExtension['modules']['speech'], config: Record<string, unknown>, defaultModel: () => string | null | undefined) {
  const model = selection.model || (typeof config.model === 'string' ? config.model : '')
  const voiceId = selection.voice_id || (typeof config.voice === 'string' ? config.voice : '')
  const streaming = getDefinedProvider(selection.provider)?.capabilities?.speech?.transport === 'bidirectional-ws'
  const streamingModel = streaming ? (model.includes('/') ? model : defaultModel()) : undefined
  return { model, voiceId, streaming, streamingModel }
}

/** The empty fields of a speech selection. */
export interface SpeechFieldStatus {
  /** Fields that the speech lacks. Without them, `createOutput` of the speech store cannot speak, so the replies stay text only. */
  missing: MissingSpeechField[]
  /** Empty fields that a catalog fills after it loads. Until then, it is unknown if the speech can speak. */
  pending: MissingSpeechField[]
}

/**
 * Tells which fields a speech selection lacks before it can speak. Both lists are empty when speech is off, or when it can speak.
 * The store picks a voice for an official provider from its voice catalog, and a streaming provider uses the default model of
 * its model catalog. While these catalogs load, their empty fields are pending, not missing.
 * A catalog that failed, that came back empty, or that nobody requested fills nothing, so its empty fields are missing.
 *
 * @param config The config of the selected provider.
 * @param defaultModel Gives the default model of the selected provider. It gives `null` when there is none, and `undefined` while the model catalog loads.
 * @param voiceCatalogLoading Whether the voice catalog of the selected provider is loading now.
 */
export function speechFieldStatus(
  selection: AiriExtension['modules']['speech'],
  config: Record<string, unknown>,
  defaultModel: () => string | null | undefined,
  voiceCatalogLoading: boolean,
): SpeechFieldStatus {
  const status: SpeechFieldStatus = { missing: [], pending: [] }
  if (!selection.provider || selection.provider === 'speech-noop')
    return status
  const { model, voiceId, streaming, streamingModel } = resolveSpeechSelection(selection, config, defaultModel)
  if (streaming ? !streamingModel?.includes('/') : !model)
    status[streaming && streamingModel === undefined ? 'pending' : 'missing'].push('model')
  if (!voiceId)
    status[picksSpeechVoiceAutomatically(selection.provider) && voiceCatalogLoading ? 'pending' : 'missing'].push('voice')
  return status
}

/** One key for a set of speech fields, for the strings that name them. It is `undefined` for no fields. */
export function speechFieldsKeyOf(fields: readonly MissingSpeechField[]): 'model' | 'voice' | 'model-voice' | undefined {
  const model = fields.includes('model')
  const voice = fields.includes('voice')
  if (model && voice)
    return 'model-voice'
  if (model)
    return 'model'
  if (voice)
    return 'voice'
  return undefined
}

const SPEECH_OUTPUT_FORMATS = ['aac', 'flac', 'mp3', 'opus', 'pcm', 'wav'] as const

/**
 * Projects one provider config onto the xsAI v1 speech request.
 * Transport and selection fields stay out of the request body.
 * A nested `extraBody` object flattens into body fields.
 * `speed`, `instructions`, and `outputFormat` also map to `providerOptions.speech`.
 */
export function toSpeechRequestOptions(config: Record<string, unknown>): {
  extraOptions: Record<string, unknown>
  providerOptions?: SpeechModelOptions['providerOptions']
} {
  const {
    apiKey: _apiKey,
    baseUrl: _baseUrl,
    baseURL: _baseURL,
    extraBody,
    model: _model,
    pcmSampleRate: _pcmSampleRate,
    streamAudio,
    streamPcm: _streamPcm,
    voice: _voice,
    ...rest
  } = config
  const nested = extraBody && typeof extraBody === 'object' && !Array.isArray(extraBody)
    ? extraBody as Record<string, unknown>
    : {}
  const speed = typeof rest.speed === 'number' ? rest.speed : undefined
  const instructions = typeof rest.instructions === 'string' ? rest.instructions : undefined
  const outputFormat = typeof rest.outputFormat === 'string'
    && (SPEECH_OUTPUT_FORMATS as readonly string[]).includes(rest.outputFormat)
    ? rest.outputFormat as typeof SPEECH_OUTPUT_FORMATS[number]
    : undefined

  return {
    extraOptions: {
      ...rest,
      ...(streamAudio === false ? { stream_format: undefined } : {}),
      ...nested,
    },
    providerOptions: speed !== undefined || instructions !== undefined || outputFormat !== undefined
      ? {
          speech: {
            ...(instructions !== undefined ? { instructions } : {}),
            ...(outputFormat !== undefined ? { outputFormat } : {}),
            ...(speed !== undefined ? { speed } : {}),
          },
        }
      : undefined,
  }
}

interface SpeechInputOptions {
  text: string
  voice: VoiceInfo
  providerConfig?: Record<string, unknown>
  forceSSML?: boolean
  supportsSSML?: boolean
}

interface SpeechInput {
  input: string
  providerConfig: Record<string, unknown>
}

interface SpeechAnalytics {
  trigger: 'auto' | 'manual'
  source: 'chat_auto_tts' | 'manual_preview' | 'settings_test'
  voice_type?: 'official_default' | 'official_selected' | 'custom_configured' | 'voice_pack'
  turn_id?: string
}

// Request status belongs to this renderer's RPC wait, not to replicated speech settings.
const useSpeechCatalogRequests = defineStore('speech-catalog-requests', () => {
  const status = refManualReset<Record<string, { loading: boolean, error: string | null }>>(() => ({}))
  return { status }
})

// Only speech's leader actions write this store. Settings proposals cannot
// replace catalogs or roll back the reset generation. A new leader inherits both.
const useSpeechCatalog = defineStore('speech-catalog', () => {
  const availableVoices = refManualReset<Record<string, VoiceInfo[]>>(() => ({}))
  const voiceCatalogIdentities = refManualReset<Record<string, VoiceCatalogIdentity>>(() => ({}))
  const resetGeneration = refManualReset(0)
  return { availableVoices, voiceCatalogIdentities, resetGeneration }
}, { synced: { state: true } })

export const useSpeechStore = defineStore('speech', () => {
  const defaultAudioCache = new SpeechAudioCache()
  const turnSegments = new Map<string, string[]>()
  const replaySegmentHistory = new Map<string, string[]>()

  function normalizeReplaySegmentsKey(text: string): string {
    return text.replace(/\s+/g, ' ').trim()
  }

  function recordSynthesizedSegment(turnId: string, segmentText: string) {
    if (!segmentText)
      return
    const segments = turnSegments.get(turnId) ?? []
    segments.push(segmentText)
    turnSegments.delete(turnId)
    turnSegments.set(turnId, segments)
    if (turnSegments.size > 100) {
      const oldestTurn = turnSegments.keys().next().value
      if (oldestTurn !== undefined)
        turnSegments.delete(oldestTurn)
    }

    const joinedKey = normalizeReplaySegmentsKey(segments.join(' '))
    if (!joinedKey)
      return
    replaySegmentHistory.delete(joinedKey)
    replaySegmentHistory.set(joinedKey, [...segments])
    if (replaySegmentHistory.size > 100) {
      const oldestReplay = replaySegmentHistory.keys().next().value
      if (oldestReplay !== undefined)
        replaySegmentHistory.delete(oldestReplay)
    }
  }

  function resolveReplaySegments(text: string): string[] | undefined {
    const key = normalizeReplaySegmentsKey(text)
    return key ? replaySegmentHistory.get(key) : undefined
  }
  const pinia = getActivePinia()
  const runtime = hasInjectionContext() ? inject(injectKeyPiniaSynced, undefined) : undefined
  const catalog = useSpeechCatalog()
  const { availableVoices, voiceCatalogIdentities, resetGeneration } = storeToRefs(catalog)
  const catalogRequests = useSpeechCatalogRequests()
  const { status: voiceCatalogStatus } = storeToRefs(catalogRequests)
  const providersStore = useProviderStore()
  const providerStore = useProviderConfigStore()
  const { allAudioSpeechProvidersMetadata } = storeToRefs(providersStore)
  const { locale } = useI18n()

  // Pinia synchronization owns live cross-window state. localStorage only
  // loads and saves durable values for this synchronized store.
  const persistenceOptions = { listenToChanges: false }

  // State
  const activeSpeechProvider = useProfileSetting<string>('speech.active-provider', 'speech-noop', persistenceOptions)
  const enabled = useProfileSetting('speech.enabled', true, persistenceOptions)
  // Disabling invalidates synthesis captured by an open response, including requests that have not started yet.
  let synthesis = new AbortController()
  watch(enabled, (value) => {
    if (value)
      synthesis = new AbortController()
    else
      synthesis.abort(new DOMException('Speech is disabled', 'AbortError'))
  }, { immediate: true, flush: 'sync' })
  onScopeDispose(() => synthesis.abort())
  const activeSpeechModel = useProfileSetting<string>('speech.active-model', '', persistenceOptions)
  const activeSpeechVoiceId = useProfileSetting<string>('speech.voice', '', persistenceOptions)
  const activeSpeechVoice = refManualReset<VoiceInfo | undefined>(undefined)

  const pitch = useProfileSetting<number>('speech.pitch', 0, persistenceOptions)
  const rate = useProfileSetting<number>('speech.rate', 1, persistenceOptions)
  const ssmlEnabled = useProfileSetting<boolean>('speech.ssml-enabled', false, persistenceOptions)
  // Each provider owns its latest request status. Settings for the active
  // provider and background provider editors must not consume each other's IO.
  const isLoadingSpeechProviderVoices = computed(() => voiceCatalogStatus.value[activeSpeechProvider.value]?.loading ?? false)
  const speechProviderError = computed(() => voiceCatalogStatus.value[activeSpeechProvider.value]?.error ?? null)
  const modelSearchQuery = refManualReset<string>('')

  // Computed properties
  const availableSpeechProvidersMetadata = computed(() => allAudioSpeechProvidersMetadata.value)

  // Computed properties
  const supportsModelListing = computed(() => {
    return providersStore.supportsModelListing(activeSpeechProvider.value)
  })

  const providerModels = computed(() => {
    return providersStore.getModelsForProvider(activeSpeechProvider.value)
  })

  const isLoadingActiveProviderModels = computed(() => {
    return providersStore.isLoadingModels[activeSpeechProvider.value] || false
  })

  const activeProviderModelError = computed(() => {
    return providersStore.modelLoadError[activeSpeechProvider.value] || null
  })

  const filteredModels = computed(() => {
    if (!modelSearchQuery.value.trim()) {
      return providerModels.value
    }

    const query = modelSearchQuery.value.toLowerCase().trim()
    return providerModels.value.filter(model =>
      model.name.toLowerCase().includes(query)
      || model.id.toLowerCase().includes(query)
      || (model.description && model.description.toLowerCase().includes(query)),
    )
  })

  const supportsSSML = computed(() => {
    // Currently only ElevenLabs and some other providers support SSML
    // only part voices are support SSML in cosyvoice-v2 which is provided by alibaba
    if (activeSpeechProvider.value === 'alibaba-cloud-model-studio' && activeSpeechModel.value === 'cosyvoice-v2') {
      return true
    }
    return ['elevenlabs', 'microsoft-speech', 'azure-speech'].includes(activeSpeechProvider.value)
  })

  // Only leader loads own these counters. Older responses for a provider cannot
  // replace its newer catalog. Caller request status has separate local ownership.
  let voiceLoadSequence = 0
  const latestVoiceLoads = new Map<string, number>()

  let localRequestSequence = 0
  let disposed = false
  const localRequests = new Map<string, { sequence: number, model?: string }>()
  const cancelPending = new Set<() => void>()

  /** Captures configuration and tracks this renderer's cancelable RPC wait. */
  async function loadVoicesForProvider(provider: string, model?: string): Promise<VoiceInfo[]> {
    if (!provider || disposed)
      return []
    const sequence = ++localRequestSequence
    localRequests.set(provider, { sequence, model })
    voiceCatalogStatus.value = { ...voiceCatalogStatus.value, [provider]: { loading: true, error: null } }
    let cancel!: () => void
    const interrupted = new Promise<VoiceInfo[]>((resolve) => {
      cancel = () => resolve([])
    })
    cancelPending.add(cancel)
    let errorMessage: string | null = null
    try {
      const configuration = providersStore.getVoiceCatalogConfiguration(provider)
      return await Promise.race([
        useSpeechStore(pinia).loadVoiceCatalog(provider, model, configuration, resetGeneration.value),
        interrupted,
      ])
    }
    catch (error) {
      if (localRequests.get(provider)?.sequence === sequence) {
        errorMessage = errorMessageFrom(error) ?? 'Unknown error'
        console.error('Failed to load speech voice catalog:', errorMessage)
      }
      return []
    }
    finally {
      cancelPending.delete(cancel)
      if (localRequests.get(provider)?.sequence === sequence) {
        localRequests.delete(provider)
        voiceCatalogStatus.value = { ...voiceCatalogStatus.value, [provider]: { loading: false, error: errorMessage } }
      }
    }
  }

  /** Releases local waiters and invalidates results owned by the outgoing leader. */
  function cancelCatalogRequests() {
    localRequests.clear()
    latestVoiceLoads.clear()
    for (const cancel of cancelPending)
      cancel()
    cancelPending.clear()
    voiceCatalogStatus.value = {}
  }

  // Reset snapshots release local RPC waits in every renderer, including
  // windows that did not initiate the reset. This watcher writes no shared state.
  watch(resetGeneration, cancelCatalogRequests, { flush: 'sync' })

  let observedLeader = runtime?.getLeaderId()
  const stopCoordination = runtime?.onCoordinationChange(({ leaderId }) => {
    // Participant heartbeats do not change request ownership. Wait for an
    // elected replacement before restarting; a gap in election is not a leader.
    if (!leaderId || leaderId === observedLeader)
      return
    if (!observedLeader) {
      // Initial election routes the startup watchers' pending calls normally.
      observedLeader = leaderId
      return
    }
    observedLeader = leaderId
    const reloads = new Map(Array.from(localRequests, ([provider, request]) => [provider, request.model]))
    // The current selection takes precedence over an interrupted preview model.
    if (activeSpeechProvider.value)
      reloads.set(activeSpeechProvider.value, activeSpeechModel.value || undefined)
    cancelCatalogRequests()
    // Let the election callback finish before routing replacement RPCs.
    // Each renderer restarts its own active queries.
    void Promise.resolve().then(() => {
      if (disposed || observedLeader !== leaderId)
        return
      for (const [provider, model] of reloads)
        void loadVoicesForProvider(provider, model)
    })
  })
  onScopeDispose(() => {
    disposed = true
    stopCoordination?.()
    cancelCatalogRequests()
  })

  /**
   * The voices of the speech selections of characters, by provider and model. Speech output reads the metadata of a
   * character voice from it, for example the language.
   *
   * It is apart from `availableVoices`, which holds one catalog for each provider and belongs to the selection of
   * this store: a load for another model there discards the catalog and clears the selected voice.
   * Each window keeps its own copy. It is not synchronized, and it does not validate a selection.
   */
  const characterVoices = new Map<string, VoiceInfo[]>()
  const latestCharacterVoiceLoads = new Map<string, number>()
  let characterVoiceLoadSequence = 0

  // A reset replaces the provider sessions and settings. The voices of characters go with them.
  watch(resetGeneration, () => {
    characterVoices.clear()
    latestCharacterVoiceLoads.clear()
  }, { flush: 'sync' })

  function characterVoicesKey(provider: string, model: string | undefined) {
    return JSON.stringify([provider, model ?? ''])
  }

  /**
   * Loads the voices of a character's speech selection, so that {@link createOutput} can read the metadata of its voice.
   *
   * A selection equal to the selection of this store needs no load, because `availableVoices` already has its catalog.
   * A failed load keeps the voices of an earlier load. An expired provider session removes them.
   */
  async function loadVoicesForCharacter(provider: string, model?: string): Promise<void> {
    if (!provider || provider === 'speech-noop' || disposed)
      return
    if (provider === activeSpeechProvider.value && (model ?? '') === activeSpeechModel.value)
      return

    const key = characterVoicesKey(provider, model)
    const sequence = ++characterVoiceLoadSequence
    latestCharacterVoiceLoads.set(key, sequence)
    try {
      const voices = await providersStore.listProviderVoices(provider, model, providersStore.getVoiceCatalogConfiguration(provider))
      // A newer load for the same selection owns the result.
      if (latestCharacterVoiceLoads.get(key) !== sequence)
        return
      if (voices === undefined)
        characterVoices.delete(key)
      else
        characterVoices.set(key, voices)
    }
    catch (error) {
      console.error('Failed to load the voices of a character:', errorMessageFrom(error) ?? 'Unknown error')
    }
  }

  /** Executes a caller's immutable catalog request in the synchronization leader. */
  async function loadVoiceCatalog(provider: string, model: string | undefined, configuration: VoiceCatalogConfiguration, generation = resetGeneration.value): Promise<VoiceInfo[]> {
    // A queued caller request from before reset cannot start new leader work.
    if (!provider || disposed || generation !== resetGeneration.value) {
      return []
    }

    // Streaming provider visibility is server-driven and only confirmed after
    // the auth probe force-configures it. Keep the gate at the public loader so
    // pages cannot bypass it and issue `/voices/streaming` while unavailable.
    if (provider === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID && !providerStore.configuredProviders[provider]) {
      return []
    }

    if (provider === activeSpeechProvider.value) {
      ensureActiveSpeechModel()
      model ??= activeSpeechModel.value || undefined
    }

    const loadSequence = ++voiceLoadSequence
    latestVoiceLoads.set(provider, loadSequence)
    if (voiceCatalogIdentities.value[provider]?.model !== model) {
      discardVoiceCatalog(provider)
    }
    const identity = await providersStore.getVoiceCatalogIdentity(model, configuration)
    // Hashing yields. Reset, a newer request, or provider ownership changes
    // during that work must not clear or replace a newer catalog.
    if (latestVoiceLoads.get(provider) !== loadSequence || identity.owner !== providersStore.voiceCatalogOwners[identity.definitionId])
      return []
    // Keep valid choices during a refresh. A model or configuration change
    // invalidates them before auto-pick can select from the previous catalog.
    if (!isEqual(voiceCatalogIdentities.value[provider], identity)) {
      discardVoiceCatalog(provider)
    }

    const voices = await providersStore.listProviderVoices(provider, model, configuration)
    // Undefined is an expired session. A cleared sequence also rejects work
    // from an outgoing leader or a reset, even if its network response arrives.
    if (latestVoiceLoads.get(provider) !== loadSequence || identity.owner !== providersStore.voiceCatalogOwners[identity.definitionId])
      return []
    if (voices === undefined) {
      // Session expiry also rejects persisted choices without a cached identity.
      if (!voiceCatalogIdentities.value[provider] && activeSpeechProvider.value === provider)
        clearVoiceSelection()
      discardVoiceCatalog(provider)
      return []
    }
    voiceCatalogIdentities.value = { ...voiceCatalogIdentities.value, [provider]: identity }
    availableVoices.value = { ...availableVoices.value, [provider]: voices }
    return voices
  }

  // Get voices for a specific provider
  function getVoicesForProvider(provider: string) {
    return availableVoices.value[provider] || []
  }

  function clearVoiceSelection() {
    activeSpeechVoiceId.value = ''
    activeSpeechVoice.value = undefined
  }

  /** Drops catalog metadata and its selected voice together; initial discovery preserves unverified persisted choices. */
  function discardVoiceCatalog(provider: string) {
    if (voiceCatalogIdentities.value[provider] && activeSpeechProvider.value === provider)
      clearVoiceSelection()
    delete voiceCatalogIdentities.value[provider]
    availableVoices.value = { ...availableVoices.value, [provider]: [] }
  }

  /** Rejects expired recommendations synchronously before any leader consumer can select them. */
  function discardExpiredVoiceCatalogs() {
    if (disposed)
      return
    for (const [provider, identity] of Object.entries(voiceCatalogIdentities.value)) {
      if (identity.owner === providersStore.voiceCatalogOwners[identity.definitionId])
        continue
      latestVoiceLoads.delete(provider)
      discardVoiceCatalog(provider)
    }
  }

  /** Routes provider ownership notifications to the leader's synchronous invalidation. */
  async function invalidateVoiceCatalogs() {
    discardExpiredVoiceCatalogs()
  }

  watch(() => providersStore.voiceCatalogOwners, async () => {
    // Remote provider snapshots can wake every renderer. Only the exposed
    // leader action may clear shared catalogs, and repeated calls are harmless.
    await Promise.resolve()
    if (disposed)
      return
    try {
      await useSpeechStore(pinia).invalidateVoiceCatalogs()
    }
    catch (error) {
      console.error('Failed to invalidate speech catalogs:', errorMessageFrom(error))
    }
  }, { immediate: true })

  // Streaming TTS voices are model-scoped: the server only returns recommended
  // voices for an explicit `?model=`. Ensure the active model is a valid
  // streaming model id so voice loading gets the right recommendations (parity
  // with the HTTP provider's auto-pick). Reseeds the server-curated default
  // both when no model is selected AND when `activeSpeechModel` still holds a
  // stale id from a previously-active provider (the global model ref is shared
  // across providers, and the per-surface reset may not have run yet). No-op
  // for non-streaming providers.
  function ensureStreamingDefaultModel() {
    if (activeSpeechProvider.value !== OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
      return
    const streamingModels = providersStore.getModelsForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
    const hasValidSelection = !!activeSpeechModel.value && streamingModels.some(m => m.id === activeSpeechModel.value)
    if (hasValidSelection)
      return
    // Replace an empty/stale (non-streaming) selection with the server default.
    // When no default can be resolved yet (catalog not loaded), clear it to ''
    // so callers pass `undefined` (server returns the full streaming catalog)
    // rather than forwarding a stale non-streaming model id as `?model=`.
    const nextModel = providersStore.getDefaultModelForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID) ?? streamingModels[0]?.id ?? ''
    if (activeSpeechModel.value === nextModel)
      return
    activeSpeechModel.value = nextModel
    // The previously-selected voice belonged to the stale/empty model context,
    // so drop it; auto-pick re-picks a recommended voice for the new model.
    clearVoiceSelection()
  }

  // A provider that publishes one model publishes no choice. An empty selection
  // keeps `configured` false until the user opens the dropdown and picks that
  // one entry, and the provider looks broken until then. This applies to every
  // single-model speech provider, not only to the VOICEVOX family.
  //
  // The voice selection stays as it is. Voices belong to the provider, not to
  // this model, and a provider switch clears both before this runs.
  function ensureSingleOptionSpeechModel() {
    // An explicit model can be a valid custom endpoint name absent from discovery.
    if (activeSpeechModel.value)
      return
    const models = providersStore.getModelsForProvider(activeSpeechProvider.value)
    if (models.length !== 1)
      return

    const onlyModelId = models[0]?.id ?? ''
    if (!onlyModelId || activeSpeechModel.value === onlyModelId)
      return

    activeSpeechModel.value = onlyModelId
  }

  function ensureActiveSpeechModel() {
    ensureStreamingDefaultModel()

    if (activeSpeechProvider.value !== OFFICIAL_SPEECH_PROVIDER_ID) {
      ensureSingleOptionSpeechModel()
      return
    }

    const models = providersStore.getModelsForProvider(OFFICIAL_SPEECH_PROVIDER_ID)
    if (!models.length)
      return

    const hasValidSelection = !!activeSpeechModel.value && models.some(m => m.id === activeSpeechModel.value)
    if (hasValidSelection)
      return

    const defaultModel = providersStore.getDefaultModelForProvider(OFFICIAL_SPEECH_PROVIDER_ID)
    activeSpeechModel.value = defaultModel && models.some(m => m.id === defaultModel)
      ? defaultModel
      : models[0]?.id ?? ''
    clearVoiceSelection()
  }

  /** Selects a source in the leader. None disables speech, and selecting the saved source restores its model and voice. */
  async function selectSource(provider: string) {
    enabled.value = provider !== 'speech-noop'
    if (!enabled.value)
      return
    const restoresStreamingSource = provider === OFFICIAL_SPEECH_PROVIDER_ID && activeSpeechProvider.value === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
    if (activeSpeechProvider.value !== provider && !restoresStreamingSource)
      await selectProviderModel(provider, '')
    return { provider: activeSpeechProvider.value, model: activeSpeechModel.value, voice_id: activeSpeechVoiceId.value }
  }

  /** Commits an explicit selection in the leader before watchers request its catalog. An omitted voice preserves an unchanged selection. */
  async function selectProviderModel(provider: string, model: string, voiceId?: string) {
    if (disposed)
      return
    const changed = activeSpeechProvider.value !== provider || activeSpeechModel.value !== model
    activeSpeechProvider.value = provider
    activeSpeechModel.value = model
    if (changed)
      clearVoiceSelection()
    ensureActiveSpeechModel()
    // Discard the previous model before applying an explicit card voice. The
    // loader must not treat that new choice as a selection from the old catalog.
    if (voiceCatalogIdentities.value[provider]?.model !== (activeSpeechModel.value || undefined))
      discardVoiceCatalog(provider)
    if (voiceId !== undefined)
      activeSpeechVoiceId.value = voiceId
    // Watchers run after this synchronous state commit. They route discovery
    // through the exposed action without publishing a follower snapshot.
    return { provider: activeSpeechProvider.value, model: activeSpeechModel.value }
  }

  // Provider and model form the catalog identity, including changes made by cards.
  // Watch both here so loading does not depend on an open settings page. Credential policy
  // belongs to the provider boundary, so this module stays auth-agnostic.
  watch([activeSpeechProvider, activeSpeechModel], async ([newProvider, newModel], _, onCleanup) => {
    if (!newProvider)
      return
    let stale = false
    onCleanup(() => {
      stale = true
    })
    // Immediate watchers run before Pinia installs action wrappers. Wait for
    // setup, then use this store's Pinia instance, even if another app is active.
    await Promise.resolve()
    if (stale)
      return
    await useSpeechStore(pinia).loadVoicesForProvider(newProvider, newModel || undefined)
    // Don't reset voice settings when changing providers to allow for persistence
  }, {
    // REVIEW: should we always load voices on init? What will happen when network is not available?
    immediate: true,
  })

  if (!activeSpeechProvider.value) {
    activeSpeechProvider.value = 'speech-noop'
  }

  // Snapshots may wake every renderer. Only the leader may apply the selection
  // and its derived voice object; the action is idempotent for repeated calls.
  watch([activeSpeechProvider, activeSpeechVoiceId, availableVoices], async () => {
    await Promise.resolve()
    try {
      await useSpeechStore(pinia).ensureActiveSpeechVoice()
    }
    catch (error) {
      console.error('Failed to route speech voice selection:', errorMessageFrom(error))
    }
  }, { immediate: true, deep: true })

  /** Applies recommendations and restores the matching runtime voice in the leader. */
  async function ensureActiveSpeechVoice() {
    if (disposed)
      return
    // A selection watcher can run before the ownership watcher reaches its RPC.
    // Reject expired recommendations at their consumer as well as on notification.
    discardExpiredVoiceCatalogs()
    const selected = pickOfficialSpeechVoice({
      activeSpeechProvider: activeSpeechProvider.value,
      activeSpeechVoiceId: activeSpeechVoiceId.value,
      availableVoices: availableVoices.value,
      uiLocale: locale.value,
    })
    if (selected)
      activeSpeechVoiceId.value = selected
    const voiceId = activeSpeechVoiceId.value
    const voices = availableVoices.value
    if (!voiceId)
      return

    // The manual control persists only the ID. Rebuild its runtime voice after discovery confirms an empty catalog for this model.
    const customOpenRouterVoice = providerStore.getProvider(activeSpeechProvider.value)?.definitionId === 'openrouter-audio-speech'
      && voiceCatalogIdentities.value[activeSpeechProvider.value]?.model === activeSpeechModel.value
      && voices[activeSpeechProvider.value]?.length === 0
    let nextVoice: VoiceInfo | undefined
    if (activeSpeechProvider.value === 'openai-compatible-audio-speech' || customOpenRouterVoice) {
      nextVoice = {
        id: voiceId,
        name: voiceId,
        description: voiceId,
        previewURL: '',
        languages: customOpenRouterVoice ? [] : [{ code: 'en', title: 'English' }],
        provider: activeSpeechProvider.value,
        gender: 'neutral',
      }
    }
    else {
      nextVoice = voices[activeSpeechProvider.value]?.find(voice => voice.id === voiceId)
    }

    if (!nextVoice || isEqual(activeSpeechVoice.value, nextVoice))
      return

    activeSpeechVoice.value = nextVoice
  }

  async function requestSpeechAudio(
    model$: ReturnType<SpeechProvider['speech']>,
    speechOptions: Parameters<typeof generateSpeech>[1],
    options: {
      streamPcm: boolean
      useWav?: boolean
      onPcmRejected?: () => void
      onWavFallback?: () => void
    },
  ): Promise<{ kind: 'pcm', bytes: ReadableStream<Uint8Array> } | { kind: 'blob', blob: Blob }> {
    const { signal, providerOptions } = speechOptions
    if (options.streamPcm) {
      try {
        // Playback of this segment starts at its first bytes, not after its complete file arrives.
        const response = await streamSpeechResponse(model$, {
          ...speechOptions,
          providerOptions: { ...providerOptions, speech: { ...providerOptions?.speech, outputFormat: 'pcm' } },
        })
        const { head, bytes } = await readHead(response.body!, ENCODED_AUDIO_HEADER_BYTES)
        signal?.throwIfAborted()
        // Some servers ignore `pcm` and send their default format without a media type. Played as samples, an MP3 file is loud noise.
        const format = detectEncodedAudio(head)
        if (!format)
          return { kind: 'pcm', bytes }
        console.warn(`[Speech] The server ignored the pcm format and sent ${format}. Speech plays after each complete file.`)
        options.onPcmRejected?.()
        return { kind: 'blob', blob: new Blob([await new Response(bytes).arrayBuffer()]) }
      }
      catch (error) {
        // xsAI rejects a response whose media type is not PCM. Such a server ignores `pcm`, so later segments use the default format.
        if (!(error instanceof XSAIError) || error.code !== 'invalid-response')
          throw error
        console.warn(`[Speech] The server ignored the pcm format: ${errorMessageFrom(error)}. Speech plays after each complete file.`)
        options.onPcmRejected?.()
      }
    }
    const requestedFormat = options.useWav ? 'wav' : providerOptions?.speech?.outputFormat
    const fallbackSpeechOptions = options.useWav
      ? { ...speechOptions, providerOptions: { ...providerOptions, speech: { ...providerOptions?.speech, outputFormat: 'wav' as const } } }
      : speechOptions
    try {
      const blob = await generateSpeech(model$, fallbackSpeechOptions)
      signal?.throwIfAborted()
      return { kind: 'blob', blob }
    }
    catch (error) {
      // xsAI rejects a WAV response when the request asked for another format such as mp3.
      if (
        requestedFormat === 'wav'
        || !(error instanceof XSAIError)
        || error.code !== 'invalid-response'
        || !WAV_CONTENT_TYPE_RE.test(errorMessageFrom(error) ?? '')
      ) {
        throw error
      }
      console.warn(`[Speech] The server returned wav instead of ${requestedFormat ?? 'mp3'}. Using wav for speech.`)
      options.onWavFallback?.()
      const blob = await generateSpeech(model$, {
        ...speechOptions,
        providerOptions: { ...providerOptions, speech: { ...providerOptions?.speech, outputFormat: 'wav' } },
      })
      signal?.throwIfAborted()
      return { kind: 'blob', blob }
    }
  }

  /**
   * Generate speech using the specified provider and settings
   *
   * @param provider The speech provider instance
   * @param model The model to use
   * @param input The text input to convert to speech
   * @param voice The voice ID to use
   * @param providerConfig Additional provider configuration
   * @returns ArrayBuffer containing the audio data
   */
  async function speech(
    provider: SpeechProvider,
    model: string,
    input: string,
    voice: string,
    providerConfig: Record<string, unknown> = {},
    analytics: SpeechAnalytics = {
      trigger: 'manual',
      source: 'manual_preview',
      voice_type: resolveVoiceType(voice),
    },
  ): Promise<ArrayBuffer> {
    const signal = synthesis.signal
    signal.throwIfAborted()
    const requestProviderConfig = activeSpeechProvider.value === OFFICIAL_SPEECH_PROVIDER_ID
      || activeSpeechProvider.value === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
      ? withAiriTtsAnalytics(providerConfig, analytics)
      : providerConfig
    const { extraOptions, providerOptions } = toSpeechRequestOptions(requestProviderConfig)
    const streamAudio = providerConfig.streamAudio !== false
    const result = await requestSpeechAudio(provider.speech(model, extraOptions), {
      input,
      providerOptions,
      signal,
      voice,
    }, {
      streamPcm: streamAudio && providerConfig.streamPcm === true,
    })

    signal.throwIfAborted()
    if (result.kind === 'pcm') {
      const pcmBytes = new Uint8Array(await new Response(result.bytes).arrayBuffer())
      signal.throwIfAborted()
      return toWavFromPCM16(pcmBytes, resolvePcmSampleRate(providerConfig))
    }
    return result.blob.arrayBuffer()
  }

  /** Captures one response's provider, voice, model, and settings before any asynchronous work. */
  function createOutput(turn: TurnRef, selection: AiriExtension['modules']['speech'], output: Pick<SpeechOutput, 'playback' | 'onPlaybackStart' | 'onPlaybackEnd' | 'onSpecial'>, audioContext: AudioContext): SpeechOutput {
    if (!enabled.value)
      return { ...output, synthesize: async () => null }
    const synthesisSignal = synthesis.signal
    const providerId = selection.provider
    const config = structuredClone(toRaw(providerStore.getProviderConfig(providerId) ?? {}))
    // The catalog of the store is the current one for the selection of the store. For another selection, the voices
    // of that exact selection come first, because the catalog of the provider can belong to another model.
    const isStoreSelection = providerId === activeSpeechProvider.value && (selection.model || '') === activeSpeechModel.value
    const characterVoice = isStoreSelection
      ? undefined
      : characterVoices.get(characterVoicesKey(providerId, selection.model || undefined))?.find(voice => voice.id === selection.voice_id)
    const selectedVoice = characterVoice ?? availableVoices.value[providerId]?.find(voice => voice.id === selection.voice_id)
    const voice = selectedVoice ? structuredClone(toRaw(selectedVoice)) : undefined
    const { model, voiceId, streaming, streamingModel } = resolveSpeechSelection(selection, config, () => providersStore.getDefaultModelForProvider(providerId))
    const useSSML = ssmlEnabled.value
    const streamAudio = providerId !== 'openai-compatible-audio-speech' || config.streamAudio !== false
    const streamPcm = providerId === 'openai-compatible-audio-speech' && streamAudio && config.streamPcm === true
    const pcmSampleRate = resolvePcmSampleRate(config)
    let pcmRejected = false
    let wavFallback = false
    const canUseSSML = ['elevenlabs', 'microsoft-speech', 'azure-speech'].includes(providerId) || (providerId === 'alibaba-cloud-model-studio' && model === 'cosyvoice-v2')
    const pitchValue = pitch.value
    const language = voice?.languages[0]?.code
    const voiceType = providerId === OFFICIAL_SPEECH_PROVIDER_ID || providerId === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
      ? 'official_selected' as const
      : 'custom_configured' as const
    if (!providerId || providerId === 'speech-noop')
      return { ...output, synthesize: async () => null }
    if (streaming) {
      if (!streamingModel?.includes('/') || !voiceId)
        throw new Error('Streaming speech requires a model and voice')
      const resource = streamingModel.split('/', 2)[1]
      return { ...output, language, stream: async (text, signal) => streamSpeech({
        audioContext,
        model: streamingModel,
        voice: voiceId,
        turnId: turn.turnId,
        ttsVoiceType: voiceType,
        bufferEntireSession: resource.startsWith('seed-tts-2.0') || resource.startsWith('seed-icl-2.0'),
        extraBody: { api_resource_id: resource, audio: { sample_rate: 24000, bit_rate: 64000 } },
      }, text, AbortSignal.any([signal, synthesisSignal])) }
    }
    if (!model || !voiceId)
      throw new Error('Speech requires a model and voice')
    const provider = providersStore.getProviderInstance<SpeechProvider>(providerId)
    return { ...output, language, synthesize: async (request, signal) => {
      signal = AbortSignal.any([signal, synthesisSignal])
      signal.throwIfAborted()
      const input = voice && useSSML && canUseSSML ? generateSSML(request.text, voice, { ...config, pitch: pitchValue }) : request.text
      const endpoint = typeof config.baseUrl === 'string'
        ? config.baseUrl
        : (typeof config.baseURL === 'string' ? config.baseURL : undefined)
      const cacheKey = createSpeechAudioCacheKey({
        providerId,
        model,
        voiceId,
        text: input,
        pitch: pitchValue,
        speed: typeof config.speed === 'number' ? config.speed : undefined,
        ssml: useSSML && canUseSSML,
        extra: {
          ...toSpeechRequestOptions(config),
          ...(endpoint ? { baseUrl: endpoint } : {}),
        },
      })
      const cached = defaultAudioCache.get(cacheKey)
      if (cached) {
        recordSynthesizedSegment(turn.turnId, request.text)
        void provider.catch(() => {})
        return cached
      }
      const client = await provider
      signal.throwIfAborted()
      const settings = providerId === OFFICIAL_SPEECH_PROVIDER_ID
        ? { ...config, airi_analytics: { trigger: 'auto', source: 'chat_auto_tts', voice_type: voiceType, turn_id: turn.turnId } }
        : config
      const { extraOptions, providerOptions } = toSpeechRequestOptions(settings)
      const model$ = client.speech(model, extraOptions)
      const speechOptions = { input, providerOptions, signal, voice: voiceId }
      const result = await requestSpeechAudio(model$, speechOptions, {
        streamPcm: streamPcm && !pcmRejected,
        useWav: wavFallback,
        onPcmRejected: () => { pcmRejected = true },
        onWavFallback: () => { wavFallback = true },
      })
      if (result.kind === 'pcm')
        return decodePcm16(result.bytes, { sampleRate: pcmSampleRate })
      if (result.blob.size > 0) {
        defaultAudioCache.set(cacheKey, result.blob)
        recordSynthesizedSegment(turn.turnId, request.text)
      }
      return result.blob
    } }
  }

  function withAiriTtsAnalytics(
    providerConfig: Record<string, unknown>,
    analytics: SpeechAnalytics,
  ): Record<string, unknown> {
    return {
      ...providerConfig,
      airi_analytics: analytics,
    }
  }

  /**
   * Classifies the active speech voice before forwarding analytics to the server.
   */
  function resolveVoiceType(voiceId: string): 'official_selected' | 'custom_configured' {
    const catalogVoice = availableVoices.value[activeSpeechProvider.value]?.some(voice => voice.id === voiceId)
    return activeSpeechProvider.value === OFFICIAL_SPEECH_PROVIDER_ID && catalogVoice ? 'official_selected' : 'custom_configured'
  }

  function generateSSML(
    text: string,
    voice: VoiceInfo,
    providerConfig?: Record<string, unknown>,
  ): string {
    const pitch = providerConfig?.pitch
    const speed = providerConfig?.speed
    const volume = providerConfig?.volume

    const prosody = {
      pitch: typeof pitch === 'number'
        ? toSignedPercent(pitch)
        : undefined,
      rate: typeof speed === 'number'
        ? speed !== 1.0
          ? `${speed}`
          : '1'
        : undefined,
      volume: typeof volume === 'number'
        ? toSignedPercent(volume)
        : undefined,
    }

    const hasProsody = Object.values(prosody).some(value => value != null)

    const ssmlXast = x('speak', { 'version': '1.0', 'xmlns': 'http://www.w3.org/2001/10/synthesis', 'xml:lang': voice.languages[0]?.code || 'en-US' }, [
      x('voice', { name: voice.id, gender: voice.gender || 'neutral' }, [
        hasProsody
          ? x('prosody', {
              pitch: prosody.pitch,
              rate: prosody.rate,
              volume: prosody.volume,
            }, [
              text,
            ])
          : text,
      ]),
    ])

    return toXml(ssmlXast)
  }

  function resolveSpeechInput(options: SpeechInputOptions): SpeechInput {
    const providerConfig = { ...options.providerConfig }
    const canUseSSML = options.supportsSSML === true

    return {
      input: options.forceSSML === true && canUseSSML
        ? generateSSML(options.text, options.voice, providerConfig)
        : options.text,
      providerConfig,
    }
  }

  const configured = computed(() => {
    if (!enabled.value)
      return false
    if (activeSpeechProvider.value === 'speech-noop')
      return false

    if (!activeSpeechProvider.value)
      return false

    let hasModel = !!activeSpeechModel.value
    let hasVoice = !!activeSpeechVoiceId.value

    // For OpenAI Compatible providers, check provider config as fallback
    if (activeSpeechProvider.value === 'openai-compatible-audio-speech') {
      const providerConfig = providerStore.getProviderConfig(activeSpeechProvider.value)
      hasModel ||= !!providerConfig?.model
      hasVoice ||= !!providerConfig?.voice
    }

    return hasModel && hasVoice
  })

  /** Releases this caller's waits, then awaits the leader's shared reset. Transport failures propagate to the caller. */
  async function resetState() {
    cancelCatalogRequests()
    await useSpeechStore(pinia).resetSettings()
  }

  /** Resets shared settings in the leader and rejects catalog results started before this reset. */
  async function resetSettings() {
    enabled.reset()
    // Invalidate request ownership before the reset publishes new settings.
    cancelCatalogRequests()
    activeSpeechProvider.reset()
    activeSpeechModel.reset()
    activeSpeechVoiceId.reset()
    activeSpeechVoice.reset()
    pitch.reset()
    rate.reset()
    ssmlEnabled.reset()
    modelSearchQuery.reset()
    catalog.$patch((state) => {
      state.availableVoices = {}
      state.voiceCatalogIdentities = {}
      state.resetGeneration++
    })
  }

  return {
    // State
    configured,
    enabled,
    activeSpeechProvider,
    activeSpeechModel,
    activeSpeechVoice,
    activeSpeechVoiceId,
    pitch,
    rate,
    ssmlEnabled,
    voiceCatalogStatus: computed(() => voiceCatalogStatus.value),
    isLoadingSpeechProviderVoices,
    speechProviderError,
    availableVoices: computed(() => availableVoices.value),
    voiceCatalogIdentities: computed(() => voiceCatalogIdentities.value),
    modelSearchQuery,

    // Computed
    availableSpeechProvidersMetadata,
    supportsSSML,
    supportsModelListing,
    providerModels,
    isLoadingActiveProviderModels,
    activeProviderModelError,
    filteredModels,

    // Actions
    speech,
    loadVoicesForProvider,
    loadVoicesForCharacter,
    loadVoiceCatalog,
    invalidateVoiceCatalogs,
    selectProviderModel,
    selectSource,
    ensureActiveSpeechVoice,
    getVoicesForProvider,
    ensureStreamingDefaultModel,
    ensureActiveSpeechModel,
    generateSSML,
    resolveSpeechInput,
    createOutput,
    audioCache: defaultAudioCache,
    resolveReplaySegments,
    resetState,
    resetSettings,
  }
}, {
  synced: {
    actions: ['loadVoiceCatalog', 'invalidateVoiceCatalogs', 'selectProviderModel', 'selectSource', 'ensureActiveSpeechVoice', 'resetSettings'],
    state: true,
  },
})
