import type { StreamingTranscriber } from '@proj-airi/core-agent'
import type { TranscriptionProvider } from '@proj-airi/provider-inference'
import type {} from 'pinia-plugin-synced'

import type { HearingTranscriberTraceOptions } from '../../libs/audio/hearing-transcriber'
import type { StreamTranscriptionOptions as AIRIStreamTranscriptionOptions, AIRIStreamTranscriptionResult } from '../../libs/providers/stream-transcription'
import type { HearingTranscriptionResult } from '../../libs/providers/transcription-types'

import { errorMessageFrom } from '@moeru/std'
import { toMediaStream } from '@proj-airi/audio/browser'
import { encodeWav, Pcm16Encoder } from '@proj-airi/audio/encoding'
import { streamWebSpeechAPITranscription } from '@proj-airi/provider-inference'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { refManualReset } from '@vueuse/core'
import { generateTranscription } from '@xsai/audio'
import { defineStore, storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref, toRaw, watch } from 'vue'

import { useAnalytics } from '../../composables/use-analytics'
import { createHearingTranscriber } from '../../libs/audio/hearing-transcriber'
import { TranscriptionProviderHolder } from '../../libs/audio/transcription-provider-holder'
import { OFFICIAL_TRANSCRIPTION_PROVIDER_ID } from '../../libs/providers'
import { APPLE_SPEECH_TRANSCRIPTION_PROVIDER_ID, executeAppleSpeechStream } from '../../libs/providers/providers/apple-speech'
import { executeSherpawStream, SHERPAW_TRANSCRIPTION_PROVIDER_ID } from '../../libs/providers/providers/sherpaw'
import { streamTranscription } from '../../libs/providers/stream-transcription'
import { useAudioContext } from '../audio'
import { useProviderConfigStore } from '../providers/config'
import { useProviderStore } from '../providers/provider'

// The settings that this module reads and writes.
defineProfileSetting('hearing', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'active-provider', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'active-model', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'active-custom-model', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'input-mode', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'auto-send-enabled', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'auto-send-delay', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'confidence-threshold', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'end-judge-enabled', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'rephrase-enabled', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'rephrase-provider', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'rephrase-model', { syncGroup: 'preferences' })
defineProfileSetting('hearing', 'speaker-recognition-enabled', { syncGroup: 'preferences' })

type TranscriptionAnalyticsErrorCode = 'permission_denied' | 'device_unavailable' | 'input_unavailable' | 'provider_error' | 'unknown'

/**
 * Normalizes transcription failures into bounded analytics error codes.
 */
function transcriptionAnalyticsErrorCode(err: unknown): TranscriptionAnalyticsErrorCode {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
      return 'permission_denied'

    if (err.name === 'NotFoundError' || err.name === 'NotReadableError')
      return 'device_unavailable'
  }

  const message = (errorMessageFrom(err) ?? '').toLowerCase()
  if (message.includes('permission') || message.includes('notallowed'))
    return 'permission_denied'

  if (message.includes('microphone') || message.includes('audio track') || message.includes('device'))
    return 'device_unavailable'

  if (message.includes('file input') || message.includes('compatible input'))
    return 'input_unavailable'

  return message ? 'provider_error' : 'unknown'
}

export interface StreamTranscriptionFileInputOptions extends Omit<AIRIStreamTranscriptionOptions, 'file'> {
  file: Blob
  fileName?: string
}

export interface StreamTranscriptionStreamInputOptions extends Omit<AIRIStreamTranscriptionOptions, 'file'> {
  inputAudioStream: ReadableStream<ArrayBuffer | ArrayBufferView>
}

/** Stream executor options. Native providers attach transport props to their model function. */
export type StreamTranscriptionOptions = (StreamTranscriptionFileInputOptions | StreamTranscriptionStreamInputOptions) & Record<string, unknown>

export type StreamTranscription = (options: StreamTranscriptionOptions) => AIRIStreamTranscriptionResult

export type { HearingTranscriptionResult } from '../../libs/providers/transcription-types'

type HearingTranscriptionInput = File | {
  file?: File
  fileName?: string
  inputAudioStream?: ReadableStream<ArrayBuffer | ArrayBufferView>
}

interface HearingTranscriptionInvokeOptions {
  signal?: AbortSignal
  confidenceThreshold?: number
  providerOptions?: Record<string, unknown>
}

export const CONFIDENCE_THRESHOLD_DISABLED = -3

export function filterTranscriptionByConfidence(
  segments: Array<{
    avg_logprob?: number
    providerMetadata?: { transcriptions?: { avgLogprob?: number } }
    text?: string
  }>,
  threshold: number,
): string {
  const scoreOf = (segment: { avg_logprob?: number, providerMetadata?: { transcriptions?: { avgLogprob?: number } } }) =>
    segment.avg_logprob ?? segment.providerMetadata?.transcriptions?.avgLogprob

  if (!segments.some(s => s != null && scoreOf(s) != null && s.text != null)) {
    return ''
  }

  return segments
    .filter(s => s != null && (scoreOf(s) ?? -Infinity) >= threshold)
    .map(s => s.text ?? '')
    .join('')
    .trim()
}

/**
 * Reads a string field from an unknown response object.
 */
function stringField(value: unknown, key: string, options: { trim?: boolean } = {}) {
  if (!value || typeof value !== 'object')
    return ''

  const field = (value as Record<string, unknown>)[key]
  if (typeof field !== 'string')
    return ''

  return options.trim === false ? field : field.trim()
}

/**
 * Reads a nested object field from an unknown response object.
 */
function objectField(value: unknown, key: string) {
  if (!value || typeof value !== 'object')
    return undefined

  const field = (value as Record<string, unknown>)[key]
  return field && typeof field === 'object' ? field : undefined
}

/**
 * Normalizes generated transcription text from OpenAI-compatible response variants.
 *
 * Before:
 * - `{ result: { text: "你好" } }`
 * - `{ segments: [{ text: "你" }, { text: "好" }] }`
 *
 * After:
 * - `"你好"`
 */
export function normalizeGeneratedTranscriptionText(response: unknown) {
  const directText = stringField(response, 'text')
  if (directText)
    return directText

  for (const envelopeKey of ['result', 'data', 'output']) {
    const nested = objectField(response, envelopeKey)
    const nestedText = stringField(nested, 'text')
    if (nestedText)
      return nestedText
  }

  const segments = objectField(response, 'segments') ?? (response && typeof response === 'object' ? (response as Record<string, unknown>).segments : undefined)
  if (Array.isArray(segments)) {
    const text = segments
      .map(segment => stringField(segment, 'text', { trim: false }))
      .join('')
      .trim()
    if (text)
      return text
  }

  return ''
}

/**
 * Builds a compact diagnostic summary for an empty transcription response.
 */
export function describeEmptyTranscriptionResponse(response: unknown) {
  if (!response || typeof response !== 'object')
    return `response=${String(response)}`

  const keys = Object.keys(response as Record<string, unknown>)
  const nestedKeys = keys
    .map((key) => {
      const nested = objectField(response, key)
      return nested ? `${key}.{${Object.keys(nested as Record<string, unknown>).join(',')}}` : ''
    })
    .filter(Boolean)

  return [
    `keys=${keys.join(',') || '(none)'}`,
    ...(nestedKeys.length ? [`nested=${nestedKeys.join(';')}`] : []),
  ].join(' ')
}

/**
 * Resolves the upload filename for transcription requests.
 *
 * Use when:
 * - OpenAI-compatible providers infer audio format from multipart filenames.
 *
 * Expects:
 * - `file.name` may carry the recorder-generated extension.
 *
 * Returns:
 * - A stable filename with an audio extension.
 */
export function resolveTranscriptionFileName(file: File, explicitFileName?: string) {
  const explicit = explicitFileName?.trim()
  if (explicit)
    return explicit

  const fileName = file.name.trim()
  if (fileName)
    return fileName

  return 'recording.wav'
}

const STREAM_TRANSCRIPTION_EXECUTORS: Record<string, StreamTranscription> = {
  'aliyun-nls-transcription': streamTranscription,
  'google-gemini-transcription': streamTranscription,
  [SHERPAW_TRANSCRIPTION_PROVIDER_ID]: executeSherpawStream,
  [APPLE_SPEECH_TRANSCRIPTION_PROVIDER_ID]: executeAppleSpeechStream,
  [OFFICIAL_TRANSCRIPTION_PROVIDER_ID]: streamTranscription,
  // Web Speech API is handled specially in transcribeForMediaStream since it works directly with MediaStream
}

const PROVIDER_MODEL_STORAGE_PREFIX = 'settings/hearing/provider-model/'

export function resolveStreamTranscriptionExecutor(providerId: string): StreamTranscription | undefined {
  return STREAM_TRANSCRIPTION_EXECUTORS[providerId]
}

/**
 * Resolves the setup error for the selected transcription provider.
 *
 * Use when:
 * - A speech pipeline entry point needs to fail before provider instantiation.
 * - User-facing diagnostics should explain the missing Hearing selection.
 *
 * Expects:
 * - `providerId` is the current `settings/hearing/active-provider` value.
 *
 * Returns:
 * - A setup error when no provider is selected, otherwise `undefined`.
 */
export function resolveActiveTranscriptionProviderError(providerId: string): string | undefined {
  if (providerId)
    return undefined

  return 'No active transcription provider selected. Select a provider in Settings > Hearing.'
}

/**
 * Resolves the transcription model from Hearing state with provider config fallback.
 *
 * Use when:
 * - OpenAI-compatible transcription stores the model in provider settings.
 * - The Hearing module has not yet synchronized that model into its active model state.
 *
 * Expects:
 * - `activeModel` is the current Hearing model value.
 * - `providerConfig.model` may contain a provider-scoped model name.
 *
 * Returns:
 * - The explicit Hearing model first, then the provider config model, otherwise an empty string.
 */
export function resolveActiveTranscriptionModel(activeModel: string, providerConfig?: Record<string, unknown>) {
  const modelFromHearing = activeModel.trim()
  if (modelFromHearing)
    return modelFromHearing

  const modelFromProviderConfig = typeof providerConfig?.model === 'string' ? providerConfig.model.trim() : ''
  return modelFromProviderConfig
}

/**
 * Resolves extra transcription request options from provider config and UI locale.
 *
 * Use when:
 * - Short ASR recordings need a language hint to avoid multilingual auto-detection drift.
 * - Provider-specific transcription prompts are configured outside the Hearing active model field.
 *
 * Expects:
 * - `uiLocale` uses a BCP-47-like language tag such as `zh-Hans` or `en-US`.
 *
 * Returns:
 * - OpenAI-compatible transcription options that can be merged into the provider request.
 */
export function resolveTranscriptionProviderOptions(providerConfig?: Record<string, unknown>, uiLocale = globalThis.navigator?.language ?? '') {
  const configuredLanguage = typeof providerConfig?.language === 'string' ? providerConfig.language.trim() : ''
  const localeLanguage = uiLocale.split(/[-_]/)[0]?.trim().toLowerCase() ?? ''
  const language = configuredLanguage || localeLanguage
  const prompt = typeof providerConfig?.prompt === 'string' ? providerConfig.prompt.trim() : ''

  return {
    ...(language ? { language } : {}),
    ...(prompt ? { prompt } : {}),
  }
}

/**
 * How Hearing starts a speech input while microphone input is on.
 *
 * - `always-on`: voice activity detection starts an input when the user speaks. The microphone stays open.
 * - `push-to-talk`: an input starts only while the user holds the Push to Talk key. The microphone opens only during the hold.
 * - `wake-word`: the microphone stays open, but only a character's wake word starts an input. Speech alone does not.
 */
export type HearingInputMode = 'always-on' | 'push-to-talk' | 'wake-word'

/**
 * Tells if a mode keeps the microphone open and runs voice activity detection.
 * The microphone settings store and `useVoiceListening` both read this, so they open and close the microphone together.
 */
export function listensContinuously(mode: HearingInputMode): boolean {
  switch (mode) {
    case 'always-on':
    case 'wake-word':
      return true
    case 'push-to-talk':
      return false
  }
}

/**
 * Tells if speech that voice activity detection finds starts an input without a wake word.
 * The voice store reads this on every window, so a mode change applies without restarting the listener.
 * Wake word detection runs in every mode that {@link listensContinuously}. A wake always starts an input for its character.
 */
export function startsInputOnSpeech(mode: HearingInputMode): boolean {
  return mode === 'always-on'
}

export const useHearingStore = defineStore('hearing-store', () => {
  const providersStore = useProviderStore()
  const providerStore = useProviderConfigStore()
  const { allAudioTranscriptionProvidersMetadata } = storeToRefs(providersStore)
  const {
    trackMicrophonePermissionDenied,
    trackSttFailed,
  } = useAnalytics()

  // Pinia synchronization owns live cross-window state. localStorage only
  // loads and saves durable values for this synchronized store.
  const persistenceOptions = { listenToChanges: false }
  const enabled = useProfileSetting('hearing.enabled', true, persistenceOptions)

  // Each enabled period owns its requests. Disabling also invalidates transcribers captured by pending recordings.
  let recognition = new AbortController()
  type TranscriptionProviderDefinition = ReturnType<typeof providersStore.getProviderDefinition>
  type TranscriptionProviderInstance = Awaited<ReturnType<TranscriptionProviderDefinition['createProvider']>>
  // A held provider instance outlives one request. The watch below ends it when Hearing is disabled.
  const providerHolder = new TranscriptionProviderHolder<TranscriptionProviderInstance>()
  watch(enabled, (value) => {
    if (value) {
      recognition = new AbortController()
    }
    else {
      recognition.abort(new DOMException('Hearing is disabled', 'AbortError'))
      providerHolder.retire()
    }
  }, { immediate: true, flush: 'sync' })
  onScopeDispose(() => {
    recognition.abort()
    providerHolder.retire()
  })

  // State
  const activeTranscriptionProvider = useProfileSetting('hearing.active-provider', '', persistenceOptions)
  const activeTranscriptionModel = useProfileSetting('hearing.active-model', '', persistenceOptions)
  const activeCustomModelName = useProfileSetting('hearing.active-custom-model', '', persistenceOptions)
  const activeModelProvider = refManualReset<string>('')
  activeModelProvider.value = activeTranscriptionProvider.value
  const transcriptionModelSearchQuery = refManualReset<string>('')
  const inputMode = useProfileSetting<HearingInputMode>('hearing.input-mode', 'always-on', persistenceOptions)
  const autoSendEnabled = useProfileSetting<boolean>('hearing.auto-send-enabled', false, persistenceOptions)
  const autoSendDelay = useProfileSetting<number>('hearing.auto-send-delay', 2000, persistenceOptions) // Default 2 seconds
  const confidenceThreshold = useProfileSetting<number>('hearing.confidence-threshold', CONFIDENCE_THRESHOLD_DISABLED, persistenceOptions)
  // Rephrasing sends transcripts to a chat model. Voice input already sends them to that model, so it is on by default.
  const rephraseEnabled = useProfileSetting<boolean>('hearing.rephrase-enabled', true, persistenceOptions)
  // A chat model reads paused transcripts and ends finished messages before the silence limit.
  const endJudgeEnabled = useProfileSetting<boolean>('hearing.end-judge-enabled', true, persistenceOptions)
  // Speaker recognition compares each voice input with the saved voiceprint and traces the score. It changes no input.
  const speakerRecognitionEnabled = useProfileSetting<boolean>('hearing.speaker-recognition-enabled', false, persistenceOptions)
  // An empty provider uses the chat model of the consciousness module.
  const rephraseProvider = useProfileSetting('hearing.rephrase-provider', '', persistenceOptions)
  const rephraseModel = useProfileSetting('hearing.rephrase-model', '', persistenceOptions)
  const verboseJsonNotSupported = ref(false)

  const providerModelStorage = {
    get(providerId: string) {
      if (typeof localStorage === 'undefined')
        return null

      return localStorage.getItem(`${PROVIDER_MODEL_STORAGE_PREFIX}${encodeURIComponent(providerId)}`)
    },
    save(providerId: string, model: string) {
      if (typeof localStorage === 'undefined')
        return

      localStorage.setItem(`${PROVIDER_MODEL_STORAGE_PREFIX}${encodeURIComponent(providerId)}`, model)
    },
    clear() {
      if (typeof localStorage === 'undefined')
        return

      for (let index = localStorage.length - 1; index >= 0; index--) {
        const key = localStorage.key(index)
        if (key?.startsWith(PROVIDER_MODEL_STORAGE_PREFIX))
          localStorage.removeItem(key)
      }
    },
  }

  watch(activeTranscriptionProvider, () => {
    verboseJsonNotSupported.value = false
  })

  // Computed properties
  const availableProvidersMetadata = computed(() => allAudioTranscriptionProvidersMetadata.value)

  // Computed properties
  const supportsModelListing = computed(() => {
    return providersStore.supportsModelListing(activeTranscriptionProvider.value)
  })

  const providerModels = computed(() => {
    return providersStore.getModelsForProvider(activeTranscriptionProvider.value)
  })

  const isLoadingActiveProviderModels = computed(() => {
    return providersStore.isLoadingModels[activeTranscriptionProvider.value] || false
  })

  const activeProviderModelError = computed(() => {
    return providersStore.modelLoadError[activeTranscriptionProvider.value] || null
  })

  async function loadModelsForProvider(provider: string) {
    if (providersStore.findProviderDefinition(provider)?.requiresCredentials === false)
      await providersStore.initializeProvider(provider)

    if (!providersStore.supportsModelListing(provider))
      return

    const catalog = await providersStore.fetchModelsForProvider(provider)
    // The server can delist an account-owned provider. Hide it until the server lists it again.
    if (catalog.available !== undefined)
      await providersStore.setProviderAvailabilityOverride(provider, catalog.available)
  }

  /** Saves the previous provider's model and restores this provider's saved model on the leader. */
  async function restoreProviderModel(provider: string) {
    if (activeTranscriptionProvider.value !== provider)
      return false

    if (activeModelProvider.value === provider)
      return true

    if (activeModelProvider.value)
      providerModelStorage.save(activeModelProvider.value, activeTranscriptionModel.value)

    const model = provider ? providerModelStorage.get(provider) ?? '' : ''
    activeTranscriptionModel.value = model
    activeCustomModelName.value = model
    activeModelProvider.value = provider
    return true
  }

  async function getModelsForProvider(provider: string) {
    if (providersStore.supportsModelListing(provider)) {
      return providersStore.getModelsForProvider(provider)
    }

    return []
  }

  const configured = computed(() => {
    if (!enabled.value || !activeTranscriptionProvider.value)
      return false

    // Web Speech API doesn't strictly need a model selected (it has a default)
    // but we still check to maintain consistency
    if (activeTranscriptionProvider.value === 'browser-web-speech-api') {
      return true // Web Speech API is ready if provider is selected and available
    }

    // For OpenAI Compatible providers, check provider config as fallback
    let hasProviderModel = false
    if (activeTranscriptionProvider.value === 'openai-compatible-audio-transcription') {
      const providerConfig = providerStore.getProviderConfig(activeTranscriptionProvider.value)
      hasProviderModel = !!providerConfig?.model
    }

    return !!activeTranscriptionModel.value || hasProviderModel
  })

  function resetState() {
    enabled.reset()
    activeTranscriptionProvider.reset()
    activeTranscriptionModel.reset()
    activeCustomModelName.reset()
    transcriptionModelSearchQuery.reset()
    inputMode.reset()
    autoSendEnabled.reset()
    autoSendDelay.reset()
    confidenceThreshold.reset()
    rephraseEnabled.reset()
    endJudgeEnabled.reset()
    speakerRecognitionEnabled.reset()
    rephraseProvider.reset()
    rephraseModel.reset()

    providerModelStorage.clear()
    activeModelProvider.reset()
  }

  /** Clears a selection whose provider settings were removed. Other hearing preferences stay unchanged. */
  async function clearUnavailableProviderSelection() {
    if (!activeTranscriptionProvider.value || providersStore.isProviderAvailableWithoutConfiguration(activeTranscriptionProvider.value))
      return

    activeModelProvider.reset()
    activeTranscriptionProvider.value = ''
    activeTranscriptionModel.value = ''
    activeCustomModelName.value = ''
    transcriptionModelSearchQuery.value = ''
  }

  async function transcription(
    providerId: string,
    provider: TranscriptionProvider,
    model: string,
    input: HearingTranscriptionInput,
    format?: 'json' | 'verbose_json',
    options?: HearingTranscriptionInvokeOptions,
  ): Promise<HearingTranscriptionResult> {
    const signal = AbortSignal.any([recognition.signal, ...(options?.signal ? [options.signal] : [])])
    signal.throwIfAborted()
    const normalizedInput = (input instanceof File ? { file: input } : input ?? {}) as {
      file?: File
      fileName?: string
      inputAudioStream?: ReadableStream<ArrayBuffer | ArrayBufferView>
    }
    const features = providersStore.getTranscriptionFeatures(providerId)
    const streamExecutor = resolveStreamTranscriptionExecutor(providerId)

    // Only a failed transcription is a product event. A voice round is already counted by `message_round`.
    function emitFailed(err: unknown) {
      const errorCode = transcriptionAnalyticsErrorCode(err)
      trackSttFailed({ provider: providerId, error_code: errorCode })
      if (errorCode === 'permission_denied') {
        trackMicrophonePermissionDenied({
          stt_provider_id: providerId,
          error_code: errorCode,
        })
      }
    }

    try {
      if (features.supportsStreamOutput && streamExecutor) {
        const request = {
          ...(provider.transcription(model, options?.providerOptions) as unknown as Record<string, unknown>),
          abortSignal: signal,
        }

        // Recorder files contain encoded media. Sherpaw accepts only the raw PCM16 stream from the live pipeline.
        if (providerId === SHERPAW_TRANSCRIPTION_PROVIDER_ID && normalizedInput.file && !normalizedInput.inputAudioStream) {
          throw new Error('Sherpaw requires live microphone input. Recorded file input is not supported.')
        }

        // Stream branches: emit succeeded with char_count=0 once the
        // executor returns successfully — char count is only known by
        // the downstream consumer of the stream, which lives outside
        // this store. Latency here = "time to start of stream".
        if (features.supportsStreamInput && normalizedInput.inputAudioStream) {
          const streamResult = streamExecutor({
            ...request,
            inputAudioStream: normalizedInput.inputAudioStream,
          } as Parameters<typeof streamExecutor>[0])
          return {
            mode: 'stream',
            ...streamResult,
          }
        }

        if (!features.supportsStreamInput && normalizedInput.file) {
          const streamResult = streamExecutor({
            ...request,
            file: normalizedInput.file,
          } as Parameters<typeof streamExecutor>[0])
          return {
            mode: 'stream',
            ...streamResult,
          }
        }

        if (features.supportsStreamInput && !normalizedInput.inputAudioStream && normalizedInput.file) {
          const streamResult = streamExecutor({
            ...request,
            file: normalizedInput.file,
          } as Parameters<typeof streamExecutor>[0])
          return {
            mode: 'stream',
            ...streamResult,
          }
        }

        if (!features.supportsGenerate || !normalizedInput.file) {
          throw new Error('No compatible input provided for streaming transcription.')
        }
      }

      if (!normalizedInput.file) {
        throw new Error('File input is required for transcription.')
      }

      const threshold = options?.confidenceThreshold ?? confidenceThreshold.value
      const useVerboseJson = !format && threshold > CONFIDENCE_THRESHOLD_DISABLED
      const language = typeof options?.providerOptions?.language === 'string' ? options.providerOptions.language : undefined
      const prompt = typeof options?.providerOptions?.prompt === 'string' ? options.providerOptions.prompt : undefined
      const response = await generateTranscription(provider.transcription(model, options?.providerOptions), {
        audio: normalizedInput.file,
        fileName: resolveTranscriptionFileName(normalizedInput.file, normalizedInput.fileName),
        language,
        providerOptions: {
          transcriptions: {
            prompt,
            responseFormat: useVerboseJson ? 'verbose_json' : format,
          },
        },
        signal,
      })

      signal.throwIfAborted()

      if (useVerboseJson) {
        if (response.segments) {
          verboseJsonNotSupported.value = false
          const filteredText = filterTranscriptionByConfidence(response.segments, threshold)
          return {
            mode: 'generate',
            ...response,
            text: filteredText,
          }
        }
        else {
          verboseJsonNotSupported.value = true
          console.warn('[Hearing] Confidence filter is enabled but the provider did not return verbose_json segments. Filtering has no effect.')
        }
      }

      const fallbackText = normalizeGeneratedTranscriptionText(response)
      return {
        mode: 'generate',
        ...response,
        text: fallbackText,
      }
    }
    catch (err) {
      emitFailed(err)
      throw err
    }
  }

  function snapshotProviderConfig(providerId: string) {
    return structuredClone(toRaw(providerStore.getProviderConfig(providerId) ?? {}))
  }

  /** Gives a provider instance to one request. During a hold, requests with the same settings share it. */
  function acquireProvider(providerId: string, config: Record<string, unknown>, definition: TranscriptionProviderDefinition) {
    return providerHolder.acquire(JSON.stringify([providerId, config]), () => definition.createProvider(config))
  }

  async function preloadHeldProvider() {
    const providerId = activeTranscriptionProvider.value
    // Web Speech recognizes live tracks without a provider instance.
    if (!enabled.value || resolveActiveTranscriptionProviderError(providerId) || providerId === 'browser-web-speech-api')
      return
    const definition = providersStore.findProviderDefinition(providerId)
    if (!definition)
      return
    // The preload counts as a request, so a hold that ends during the load disposes the instance after it.
    const lease = await acquireProvider(providerId, snapshotProviderConfig(providerId), definition)
    try {
      if (!lease.retired && 'preload' in lease.provider && typeof lease.provider.preload === 'function')
        await lease.provider.preload()
    }
    finally {
      await lease.release()
    }
  }

  /**
   * Keeps one provider instance for the Hearing settings until the returned function runs.
   *
   * Inputs in that time share the instance. So a provider that loads a local model, for example Sherpaw,
   * loads it once and not for each input. The load starts now, so the first input does not wait for it.
   */
  function holdTranscriptionProvider(): () => void {
    const release = providerHolder.hold()
    void preloadHeldProvider().catch(error => console.warn('Failed to preload transcription provider', error))
    return release
  }

  /** Freezes Hearing settings for one request. The controller supplies media and owns cancellation. */
  function createTranscriber(providerId = activeTranscriptionProvider.value, trace: HearingTranscriberTraceOptions = {}): StreamingTranscriber {
    const recognitionSignal = recognition.signal
    recognitionSignal.throwIfAborted()
    const config = snapshotProviderConfig(providerId)
    const model = resolveActiveTranscriptionModel(activeTranscriptionModel.value, config)
    const threshold = confidenceThreshold.value
    const providerOptions = resolveTranscriptionProviderOptions(config)
    const features = providersStore.getTranscriptionFeatures(providerId)
    const definition = providersStore.getProviderDefinition(providerId)
    // The provider decides its upload format. Every format starts from the same captured PCM stream.
    let upload: 'media-stream' | 'pcm' | 'file' = 'file'
    if (providerId === 'browser-web-speech-api')
      upload = 'media-stream'
    else if (providerId === SHERPAW_TRANSCRIPTION_PROVIDER_ID || features.supportsStreamInput)
      upload = 'pcm'
    const transcriber = createHearingTranscriber(async (audio, signal) => {
      const setupError = resolveActiveTranscriptionProviderError(providerId)
      if (setupError)
        throw new Error(setupError)
      if (upload === 'media-stream') {
        // Web Speech recognizes live tracks. Stopping recognition after playback drains keeps the final result.
        // The shared context is created on first use, so stores without Web Speech never allocate audio hardware.
        const media = toMediaStream(audio, useAudioContext().audioContext, signal)
        const result = streamWebSpeechAPITranscription(media.media, { ...providerOptions, continuous: true, interimResults: true, abortSignal: signal })
        void media.done.then(() => result.recognition?.stop(), () => {})
        return { mode: 'stream', ...result }
      }
      const { provider, release } = await acquireProvider(providerId, config, definition)
      let disposal: Promise<void> | undefined
      const dispose = () => {
        disposal ??= Promise.resolve().then(async () => {
          signal.removeEventListener('abort', abort)
          await release()
        })
        return disposal
      }
      function abort() {
        void dispose().catch(error => console.error('Failed to dispose transcription provider', error))
      }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) {
        await dispose()
        signal.throwIfAborted()
      }
      if (!('transcription' in provider) || !provider.transcription) {
        await dispose()
        throw new Error('Provider does not support transcription')
      }
      const input = upload === 'pcm'
        ? { inputAudioStream: new Pcm16Encoder(audio, { sampleRate: 16000, signal }).stream }
        : new File([await encodeWav(audio, { sampleRate: 16000, channels: 1 }, signal)], 'recording.wav', { type: 'audio/wav' })
      try {
        const result = await transcription(providerId, provider, model, input, undefined, { signal, confidenceThreshold: threshold, providerOptions })
        if (result.mode === 'stream') {
          void result.text.then(dispose, dispose).catch(error => console.error('Failed to dispose transcription provider', error))
        }
        else {
          await dispose()
        }
        return result
      }
      catch (error) {
        await dispose()
        throw error
      }
    }, trace)
    return {
      transcribe: request => transcriber.transcribe({
        ...request,
        signal: AbortSignal.any([request.signal, recognitionSignal]),
      }),
    }
  }

  return {
    enabled,
    activeTranscriptionProvider,
    activeTranscriptionModel,
    availableProvidersMetadata,
    activeCustomModelName,
    transcriptionModelSearchQuery,
    inputMode,
    autoSendEnabled,
    autoSendDelay,
    confidenceThreshold,
    rephraseEnabled,
    endJudgeEnabled,
    speakerRecognitionEnabled,
    rephraseProvider,
    rephraseModel,
    verboseJsonNotSupported,

    supportsModelListing,
    providerModels,
    isLoadingActiveProviderModels,
    activeProviderModelError,
    configured,

    getSavedProviderModel: providerModelStorage.get,
    saveProviderModel: providerModelStorage.save,
    restoreProviderModel,

    transcription,
    createTranscriber,
    holdTranscriptionProvider,
    loadModelsForProvider,
    getModelsForProvider,
    clearUnavailableProviderSelection,
    resetState,
  }
}, {
  synced: {
    actions: ['clearUnavailableProviderSelection', 'restoreProviderModel'],
    state: true,
  },
})
