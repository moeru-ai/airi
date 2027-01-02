import type { ProgressInfo } from '@xsai-transformers/shared/types'
import type { SpeechModel, TranscriptionModel } from '@xsai/audio'
import type { EmbeddingModel } from '@xsai/embed'
import type { ModelCatalog } from '@xsai/model'
import type { LanguageModel, LanguageModelOptions } from '@xsai/text'
import type { ResponsesProviderTool } from '@xsai/text-responses'
import type { MaybePromise } from 'clustr'
import type { $ZodType } from 'zod/v4/core'

/** Wire configuration metadata carried alongside a v1 LanguageModel. */
export interface GenerationRequestConfig {
  apiKey?: string
  baseURL: string | URL
  headers?: Record<string, string>
  model: string
  providerOptions?: LanguageModelOptions['providerOptions']
  reasoningEffort?: LanguageModelOptions['reasoningEffort']
}

/** Request configuration for the Responses protocol. */
export type ResponsesConfig = GenerationRequestConfig

/** A tool that the provider runs on its own servers, for example `{ type: 'web_search' }`. */
export type HostedTool = ResponsesProviderTool

/**
 * The hosted web search of a provider. Only its own endpoints receive the declaration.
 * Each protocol declares search in its own way. A protocol without an entry has no hosted search.
 */
export interface HostedWebSearch {
  /** Base URLs of the provider's own endpoints. Proxies and custom endpoints do not inherit the declaration. */
  endpoints: readonly string[]
  /** Server tools that Responses and Messages requests declare. */
  tools?: { readonly responses?: HostedTool, readonly messages?: HostedTool }
  /** Body fields that turn on search in a Chat Completions request, for example `{ enable_search: true }`. */
  chatBody?: Readonly<Record<string, unknown>>
}

/** A Chat Completions request. */
export interface ChatCompletionsGenerationRequest {
  protocol: 'chat-completions'
  model: LanguageModel
  config: GenerationRequestConfig
  /**
   * The same model with the search fields of the provider in its body. Chat Completions has no per-request search
   * declaration, so Core Agent picks this model only where provider tools are allowed.
   */
  searchModel?: LanguageModel
}

/** A Responses request. */
export interface ResponsesGenerationRequest {
  protocol: 'responses'
  model: LanguageModel
  config: GenerationRequestConfig
  /** The hosted search tool to declare. Absent when search is off or the endpoint has no search. */
  webSearch?: HostedTool
}

/** A Messages request. */
export interface MessagesGenerationRequest {
  protocol: 'messages'
  model: LanguageModel
  config: GenerationRequestConfig
  /** The hosted search tool to declare. Absent when search is off or the endpoint has no search. */
  webSearch?: HostedTool
}

/** A resolved request selects exactly one wire protocol before context projection. */
export type GenerationRequest = ChatCompletionsGenerationRequest | ResponsesGenerationRequest | MessagesGenerationRequest

/** A provider that owns protocol selection and model capabilities. */
export interface GenerationProvider {
  generation: (model: string, options?: ChatRequestOptions) => GenerationRequest
}

/** A provider that exposes a v1 chat LanguageModel via `chat()`. */
export interface ChatProvider<TExtraOptions = ChatRequestOptions> {
  chat: (model: string, options?: TExtraOptions) => GenerationRequest
}

/** A provider that exposes a v1 EmbeddingModel. */
export interface EmbedProvider<TExtraOptions = Record<string, unknown>> {
  embed: (model: string, options?: TExtraOptions) => EmbeddingModel
}

/** A provider that exposes a v1 ModelCatalog. */
export interface ModelProvider {
  model: () => ModelCatalog
}

/** A provider that exposes a v1 SpeechModel. */
export interface SpeechProvider<TExtraOptions = Record<string, unknown>> {
  speech: (model: string, options?: TExtraOptions) => SpeechModel
}

/** A provider that exposes a v1 TranscriptionModel. */
export interface TranscriptionProvider<TExtraOptions = Record<string, unknown>> {
  transcription: (model: string, options?: TExtraOptions) => TranscriptionModel
}

/** Declares implemented protocols. The default must be one of the supported protocols. */
export type GenerationCapabilities = {
  [Protocol in GenerationRequest['protocol']]: {
    /** The preferred protocol is first in the selector. */
    supportedProtocols: readonly [Protocol, ...GenerationRequest['protocol'][]]
    defaultProtocol: Protocol
    /** Hosted search of the provider. It is on by default, and the user can turn it off. */
    webSearch?: HostedWebSearch
  }
}[GenerationRequest['protocol']]

/**
 * Image reads that a vision provider answers at once when its definition
 * declares no limit. Cloud providers answer several reads in parallel, and four
 * keeps a message with several images fast without flooding the provider.
 */
export const DEFAULT_CONCURRENT_VISION_READS = 4

/** Narrows instances that already expose AIRI's protocol-neutral inference capability. */
export function isGenerationProvider(provider: ProviderInstance): provider is GenerationProvider {
  return 'generation' in provider && typeof provider.generation === 'function'
}

/**
 * Adapts chat provider instances at the provider boundary. Existing native instances keep their identity.
 * Non-chat definitions return undefined. Core-agent receives only the returned generation interface.
 */
export function getGenerationProvider(provider: ProviderInstance): GenerationProvider | undefined {
  if (isGenerationProvider(provider))
    return provider
  if ('chat' in provider && typeof provider.chat === 'function')
    return { generation: (model, options) => provider.chat(model, options) }
}

/** Applies one reasoning choice to every request of a provider. Undefined options keep the provider default. */
export function withReasoning(provider: GenerationProvider, options: ChatRequestOptions | undefined): GenerationProvider {
  return { generation: model => provider.generation(model, options) }
}

/** Translates a provider label or description for the active interface locale. */
export type ProviderTranslator = (input: string) => string

/** Context shared by provider callbacks that need interface translation. */
export interface ProviderContext {
  /** Translates labels and descriptions for the active interface locale. */
  t: ProviderTranslator
}

export type ProviderInstance
  = | GenerationProvider
    | ChatProvider<ChatRequestOptions>
    | EmbedProvider
    | SpeechProvider
    | TranscriptionProvider
    | ModelProvider

/** A complete transcript snapshot that replaces earlier volatile text. */
export interface StreamTranscriptionSnapshot {
  durationMilliseconds: number
  isFinal: boolean
  locale: string
  startMilliseconds: number
  text: string
  type: 'transcript.text.snapshot'
}

/** Validation lifecycle for one serializable provider configuration. */
export type ProviderValidationStatus = 'unconfigured' | 'validating' | 'configured' | 'invalid' | 'bypassed'
export type ProviderConfiguredBy = 'user' | 'authentication'

/** Serializable configuration for one provider instance. */
export interface InferenceServiceProvider {
  /** Stable provider instance id. */
  id: string
  /** Provider definition id from the built-in provider registry. */
  definitionId: string
  /** Provider-specific configuration values. */
  config: Record<string, unknown>
  /** Current validation state for this provider configuration. */
  status: ProviderValidationStatus
  /** Lifecycle owner that creates and revokes this provider configuration. */
  configuredBy: ProviderConfiguredBy
}

export function isModelProvider(providerInstance: ProviderInstance): providerInstance is ModelProvider {
  if ('model' in providerInstance && typeof providerInstance.model === 'function') {
    return true
  }

  return false
}

export interface ProviderOnboardingField {
  key: string
  type: 'text' | 'password'
  label: string
  description?: string
  placeholder?: string
  required?: boolean
  defaultValue?: string
}

/** Inputs available while a Provider builds its configuration schema. */
export interface ProviderConfigContext<TConfig> extends ProviderContext {
  /** Cancels runtime discovery that contributes schema metadata. */
  abortSignal?: AbortSignal
  /** Current draft values. Providers can use them to resolve dependent fields. */
  config?: Partial<TConfig>
}

/** Serializable model discovery result returned across renderer boundaries. */
export interface ProviderModelCatalog {
  /** Models discovered for this provider. */
  models: ModelInfo[]
  /** Whether the server exposes this catalog. Absent when discovery did not return an authoritative state. */
  available?: boolean
  /** Last authoritative availability retained by the action owner after discovery fails. */
  lastKnownAvailable?: boolean
  /** Server-selected model id, or null when the server has no default. */
  defaultModel?: string | null
}

export interface ProviderExtraMethods<TConfig> {
  listModelCatalog?: (config: TConfig, provider: ProviderInstance, contextOptions?: ProviderContext) => Promise<ProviderModelCatalog>
  listModels?: (config: TConfig, provider: ProviderInstance, contextOptions?: ProviderContext) => Promise<ModelInfo[]>
  /**
   * Selects serializable configuration fields used by voice discovery. The cache
   * fingerprints these fields separately from model and authentication ownership.
   * Omit synthesis-only controls. Without a selector, all config fields invalidate the cache.
   */
  voiceCatalogConfig?: (config: TConfig) => Record<string, unknown>
  /**
   * Returns the voice catalogue. `model` lets providers whose voices vary by
   * model variant (Volcengine streaming TTS 1.0 vs 2.0 differ in catalogue)
   * narrow the result. Providers with a single catalogue ignore it.
   * The request owner aborts the signal when its session ends. Adapters must
   * discard aborted response side effects, including recommendation caches.
   */

  listVoices?: (config: TConfig, provider: ProviderInstance, model?: string, signal?: AbortSignal) => Promise<VoiceInfo[]>
  loadModel?: (config: TConfig, provider: ProviderInstance, hooks?: { onProgress?: (progress: ProgressInfo) => Promise<void> | void }) => Promise<void>
}

export interface ProviderValidationResult {
  errors: Array<{ error: unknown, errorKey?: string }>
  reason: string
  reasonKey: string
  valid: boolean
}

/**
 * Validator ID fragment for the chat completions probe.
 * Matched via `.includes()` against validator instance ids
 * (e.g. `openai-compatible:check-chat-completions`).
 */
export const CHAT_COMPLETIONS_VALIDATOR_ID = 'check-chat-completions'

export enum ProviderValidationCheck {
  /** Lightweight GET to /models endpoint to check reachability (definition system) */
  Connectivity = 'connectivity',
  /** Fetch model list and verify non-empty */
  ModelList = 'model_list',
  /** Send generateText ping with fine-grained error handling and caching (definition system) */
  ChatCompletions = 'chat_completions',
  /**
   * @deprecated
   * Being used in builder system (a deprecated provider creation protocol),
   * currently used by only OpenAI TTS && OpenAI Transcription.
   * Send generateText ping with simple pass/fail, fallback to 'test' model (builder system)
   */
  Health = 'health',
}

export interface ProviderValidatorSchedule {
  mode: 'once' | 'interval'
  intervalMs?: number
}

export interface ProviderConfigValidator<TConfig> {
  id: string
  name: string
  validator: (config: TConfig, contextOptions: ProviderContext) => MaybePromise<ProviderValidationResult>
  schedule?: ProviderValidatorSchedule
}

export interface ProviderRuntimeValidator<TConfig> {
  id: string
  name: string
  validator: (config: TConfig, provider: ProviderInstance, providerExtra: ProviderExtraMethods<TConfig>, contextOptions: ProviderContext) => MaybePromise<ProviderValidationResult>
  schedule?: ProviderValidatorSchedule
}

/**
 * Advisory route metadata derived from `@xsai-ext/providers-data` snapshots.
 * Reported search abilities do not select an AIRI native tool implementation.
 */
export interface ModelMetadata {
  abilities?: {
    functionCall?: boolean
    reasoning?: boolean
    vision?: boolean
  }
  maxOutput?: number
}

export interface ModelInfo {
  metadata?: ModelMetadata
  /** Provider-reported reasoning constraints for this model, when available. */
  reasoning?: { mandatory?: boolean }
  id: string
  name: string
  provider: string
  description?: string
  /** Price of this model as a multiple of the base price, when the provider bills by it. The UI localizes the label. */
  costMultiplier?: number
  capabilities?: string[]
  /** Input media declared by the provider model catalog. Missing means unknown. */
  inputModalities?: string[]
  contextLength?: number
  deprecated?: boolean
}

export interface VoiceInfo {
  id: string
  name: string
  provider: string
  /** Locales for which the server recommends this voice in this catalog response. */
  recommendedFor?: string[]
  compatibleModels?: string[]
  description?: string
  /** Price of this voice as a multiple of the base price, when the provider bills by it. The UI localizes the label. */
  costMultiplier?: number
  gender?: string
  deprecated?: boolean
  previewURL?: string
  languages: {
    code: string
    title: string
  }[]
}

/** A provider definition and its configuration contract. */
export interface ProviderDefinition<TConfig = Record<string, unknown>, TId extends string = string> {
  /** Stable provider definition id. */
  id: TId
  order?: number
  tasks: string[]
  nameLocalize: (ctx: ProviderContext) => string // i18n key for provider name
  name: string // Default name (fallback)
  descriptionLocalize: (ctx: ProviderContext) => string // i18n key for provider description
  description: string // Default description (fallback)
  /**
   * Iconify JSON icon name for the provider.
   *
   * Icons are available for most of the AI provides under @proj-airi/lobe-icons.
   */
  icon?: string
  iconColor?: string
  /**
   * In case of having image instead of icon, you can specify the image URL here.
   */
  iconImage?: string

  /**
   * Indicates whether the provider is available.
   * If not specified, the provider is always available.
   *
   * May be specified when any of the following criteria is required:
   *
   * Platform requirements:
   *
   * - app-* providers are only available on desktop, this is responsible for Tauri runtime checks
   * - web-* providers are only available on web, this means Node.js and Tauri should not be imported or used
   *
   * System spec requirements:
   *
   * - may requires WebGPU / NVIDIA / other types of GPU,
   *   on Web, WebGPU will automatically compiled to use targeting GPU hardware
   * - may requires significant amount of GPU memory to run, especially for
   *   using of small language models within browser or Tauri app
   * - may requires significant amount of memory to run, especially for those
   *   non-WebGPU supported environments.
   */
  isAvailableBy?: () => MaybePromise<boolean>

  /**
   * If false, the provider does not require user-provided credentials (e.g. API keys).
   * Used for built-in providers that authenticate via JWT Bearer tokens.
   */
  requiresCredentials?: boolean

  /**
   * Lifecycle owner for provider configurations created from this definition.
   *
   * @default 'user'
   */
  configuredBy?: ProviderConfiguredBy

  /** Builds the validation schema and its UI metadata for the current draft. */
  createProviderConfig: (contextOptions: ProviderConfigContext<TConfig>) => MaybePromise<$ZodType<TConfig>>
  onboardingFields?: (ctx: ProviderContext) => MaybePromise<ProviderOnboardingField[]>
  createProvider: (config: TConfig) => MaybePromise<ProviderInstance>
  extraMethods?: ProviderExtraMethods<TConfig>
  /**
   * Returns true when the configuration has enough input for automatic validation.
   * Provider settings keep the status unconfigured while this function returns false.
   *
   * @default false
   */
  validationRequiredWhen?: (config: TConfig) => MaybePromise<boolean>
  /**
   * An endpoint of this provider can serve no model list. It then answers 404 to the list request, or lists nothing, and
   * the settings ask for a model name.
   *
   * @default false
   */
  modelListOptional?: boolean
  validators?: {
    validateConfig?: Array<(contextOptions: ProviderContext) => MaybePromise<ProviderConfigValidator<TConfig>>>
    validateProvider?: Array<(contextOptions: ProviderContext) => MaybePromise<ProviderRuntimeValidator<TConfig>>>
  }
  capabilities?: {
    chat?: {
      generation?: GenerationCapabilities
      reasoning?: ChatReasoningCapability
    }
    vision?: {
      /**
       * How many image reads the provider answers at once. Stage queues the
       * other reads of each window, so a queued read does not spend its timeout.
       *
       * @default {@link DEFAULT_CONCURRENT_VISION_READS}
       */
      concurrentReads: number
    }
    transcription?: {
      protocol: 'websocket' | 'http' | 'native'
      generateOutput: boolean
      streamOutput: boolean
      streamInput: boolean
    }
    /**
     * Declares the TTS transport this provider speaks. The host uses it to
     * select its TTS session adapter:
     *
     * - `rest` (default when this whole block is absent): the host opens
     *   a `pipelines-audio` IntentHandle and the provider's `speech()` is
     *   called per-segment by the speech-pipeline `tts()` callback. This
     *   matches every OpenAI-shaped HTTP TTS provider.
     * - `bidirectional-ws`: the host opens one streaming TTS WebSocket
     *   for the whole LLM intent and forwards raw token chunks without
     *   client-side segmentation. The provider's `speech()` is unused
     *   for synthesis on this path (kept only for legacy fallback).
     *
     * Designed so a future provider (ElevenLabs streaming, OpenAI Realtime
     * Voice, etc.) only needs to set this flag — Stage and the session
     * factory do not need to know each provider's id.
     */
    speech?: {
      transport: 'rest' | 'bidirectional-ws'
      /**
       * Whether the voice catalogue differs for each model, as on the AIRI server.
       * Then the catalogue of one model is not the catalogue of the provider.
       * A caller that needs every voice, such as the settings search, asks `listVoices` once for each model.
       */
      voicesByModel?: boolean
    }
  }
  /**
   * When true, hides the "skip chat ping check" checkbox in the UI even
   * when the provider defines a ChatCompletions validator.
   *
   * By default, the checkbox is shown automatically whenever a provider
   * includes a ChatCompletions runtime validator. Set this to `true` for
   * providers where skipping that check is not meaningful or has not been
   * verified yet.
   */
  disableChatPingCheckUI?: boolean
  business?: (contextOptions: ProviderContext) => {
    troubleshooting?: {
      validators?: {
        openaiCompatibleCheckConnectivity?: {
          label?: string
          content?: string
        }
      }
    }
  }
}

/**
 * How much a model thinks before it answers: `disabled`, `enabled` for a model that has only a switch, or a level that
 * the model lists, for example `low` or `max`. One level name can mean a different depth on each model.
 */
export type ChatReasoningChoice = 'disabled' | 'enabled' | (string & {})

/** The thinking that one model offers. */
export interface ModelReasoning {
  /** The choices from the least to the most thinking. A model without a known control has none. */
  choices: readonly ChatReasoningChoice[]
  /** What the model does when a request names no choice. Undefined when the catalog does not tell. */
  default?: ChatReasoningChoice
}

/** User-selected options that a provider applies to one chat request. */
export interface ChatRequestOptions {
  /** The requested thinking. A provider replaces a choice that the model does not have. See `resolveReasoning`. */
  reasoning: ChatReasoningChoice
}

/** The thinking controls that AIRI implements for a provider. */
export interface ChatReasoningCapability {
  /**
   * Stage passes the saved provider config, so the settings page lists only the choices that a request with that config
   * carries, and names the default that the config sets.
   */
  of: (model: string, config?: Readonly<Record<string, unknown>>) => ModelReasoning
  /**
   * The request fields that turn thinking on or off, for a provider with a field of its own.
   *
   * @default the effort `medium` or `none`
   */
  switchBody?: (enabled: boolean) => Record<string, unknown>
}
