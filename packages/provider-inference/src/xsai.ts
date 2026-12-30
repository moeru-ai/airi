import type { ProtocolAdapters, Provider, ProviderInput } from '@xsai-ext/providers/core'
import type { SpeechModel, TranscriptionModel } from '@xsai/audio'
import type { EmbeddingModel } from '@xsai/embed'
import type { ModelCatalog } from '@xsai/model'
import type { HttpOptions } from '@xsai/shared'

import type { ReasoningFields } from './reasoning'
import type {
  ChatProvider,
  ChatReasoningCapability,
  ChatRequestOptions,
  EmbedProvider,
  GenerationRequest,
  ModelProvider,
  SpeechProvider,
  TranscriptionProvider,
} from './types'

import { createProvider } from '@xsai-ext/providers/core'
import { speech, transcriptions, transcriptionsNonStreaming } from '@xsai/audio'
import { embeddings } from '@xsai/embed'
import { models } from '@xsai/model'
import { chat } from '@xsai/text-chat'
import { messages } from '@xsai/text-messages'
import { responses } from '@xsai/text-responses'

import { reasoningFields } from './reasoning'

export const xsaiProtocols = {
  embed: { embeddings },
  models,
  speech: { speech },
  text: { chat, messages, responses },
  transcription: { transcriptions: transcriptionsNonStreaming },
} as const satisfies ProtocolAdapters

export interface CatalogProviderOptions {
  apiKey?: string
  baseURL?: string | URL
  extraBody?: Record<string, unknown>
  fetch?: HttpOptions['fetch']
  headers?: Record<string, string>
  protocol?: Exclude<GenerationRequest['protocol'], 'gemini'>
  /** The thinking controls of the provider. Without them, a requested choice has no effect. */
  reasoning?: ChatReasoningCapability
  /** The fields of a request that names no choice, for a provider with a thinking setting of its own. */
  reasoningDefault?: ReasoningFields
  variables?: Record<string, string>
  webSearch?: (baseURL: string | URL) => boolean
}

/**
 * A request with a choice takes the fields of that choice. A request without one takes the default of the provider, for
 * example the thinking mode of its settings. The extra body of the provider and of the choice merge, so neither drops
 * the other.
 */
function fieldsOf(
  options: Pick<CatalogProviderOptions, 'extraBody' | 'reasoning' | 'reasoningDefault'>,
  model: string,
  chatOptions: ChatRequestOptions | undefined,
): ReasoningFields {
  const fields = chatOptions ? reasoningFields(options.reasoning, model, chatOptions.reasoning) : options.reasoningDefault
  return {
    ...fields,
    extraBody: options.extraBody || fields?.extraBody ? { ...options.extraBody, ...fields?.extraBody } : undefined,
  }
}

/**
 * Builds a v1 provider instance from an `@xsai-ext/providers-data` snapshot or endpoint object
 * using `@xsai-ext/providers/core` with zero dynamic imports.
 */
export function createCatalogProvider(
  input: Provider | ProviderInput,
  options: CatalogProviderOptions = {},
): ChatProvider & EmbedProvider & ModelProvider & SpeechProvider & TranscriptionProvider & {
  generation: (model: string, chatOptions?: ChatRequestOptions) => GenerationRequest
} {
  const bind = (fetch: HttpOptions['fetch']) => createProvider(input, {
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    extraBody: options.extraBody,
    fetch,
    headers: options.headers,
    protocols: xsaiProtocols,
    variables: options.variables,
  })

  const bound = bind(options.fetch)

  const resolveBaseURL = (protocol: 'chat' | 'messages' | 'responses', model: string): string | URL => {
    if (options.baseURL)
      return options.baseURL
    try {
      const resolved = bound.resolve(model, { protocols: [protocol] })
      return resolved.options.baseURL
    }
    catch {
      return typeof input === 'object' && 'baseURL' in input && typeof input.baseURL === 'string'
        ? input.baseURL
        : ''
    }
  }

  const generation = (model: string, chatOptions?: ChatRequestOptions): GenerationRequest => {
    const protocol = options.protocol ?? 'chat-completions'
    const wireProtocol = protocol === 'chat-completions' ? 'chat' : protocol
    const baseURL = resolveBaseURL(wireProtocol, model)
    const { extraBody, reasoningEffort } = fieldsOf(options, model, chatOptions)
    const languageModel = bound.text(model, { protocol: wireProtocol, extraBody })
    const withFetch = options.fetch || protocol === 'messages'
      ? undefined
      : (send: NonNullable<HttpOptions['fetch']>) =>
          bind(send).text(model, { protocol: wireProtocol, extraBody })
    const config = {
      apiKey: options.apiKey,
      baseURL,
      headers: options.headers,
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    }

    if (protocol === 'responses') {
      return {
        config,
        model: languageModel,
        withFetch,
        protocol: 'responses',
        webSearch: options.webSearch?.(baseURL) ?? false,
      }
    }

    return {
      config,
      model: languageModel,
      withFetch,
      protocol,
    }
  }

  return {
    chat: generation,
    embed: (model: string): EmbeddingModel => bound.embed(model),
    generation,
    model: (): ModelCatalog => bound.models(),
    speech: (model: string, extraOptions?: Record<string, unknown>): SpeechModel => bound.speech(model, extraOptions ? { extraBody: extraOptions } : undefined),
    transcription: (model: string, extraOptions?: Record<string, unknown>): TranscriptionModel => bound.transcription(model, extraOptions ? { extraBody: extraOptions } : undefined),
  }
}

export interface OpenAICompatibleProviderOptions {
  apiKey?: string
  baseURL: string | URL
  extraBody?: Record<string, unknown>
  fetch?: HttpOptions['fetch']
  headers?: Record<string, string>
  protocol?: 'chat-completions' | 'responses'
  /** The thinking controls of the provider. Without them, a requested choice has no effect. */
  reasoning?: ChatReasoningCapability
  /** The fields of a request that names no choice, for a provider with a thinking setting of its own. */
  reasoningDefault?: ReasoningFields
  streamingTranscription?: boolean
  webSearch?: (baseURL: string | URL) => boolean
}

/**
 * Builds a v1 provider instance directly from wire adapters for custom or local OpenAI-compatible endpoints.
 */
export function createOpenAICompatibleProvider(
  options: OpenAICompatibleProviderOptions,
): ChatProvider & EmbedProvider & ModelProvider & SpeechProvider & TranscriptionProvider & {
  generation: (model: string, chatOptions?: ChatRequestOptions) => GenerationRequest
} {
  const generation = (model: string, chatOptions?: ChatRequestOptions): GenerationRequest => {
    const protocol = options.protocol ?? 'chat-completions'
    const { extraBody, reasoningEffort } = fieldsOf(options, model, chatOptions)
    const httpOptions: HttpOptions = {
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      extraBody,
      fetch: options.fetch,
      headers: options.headers,
      model,
    }
    const config = {
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      headers: options.headers,
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    }

    if (protocol === 'responses') {
      return {
        config,
        model: responses(httpOptions),
        withFetch: options.fetch ? undefined : send => responses({ ...httpOptions, fetch: send }),
        protocol: 'responses',
        webSearch: options.webSearch?.(options.baseURL) ?? false,
      }
    }

    return {
      config,
      model: chat(httpOptions),
      withFetch: options.fetch ? undefined : send => chat({ ...httpOptions, fetch: send }),
      protocol: 'chat-completions',
    }
  }

  return {
    chat: generation,
    embed: (model: string): EmbeddingModel => embeddings({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      extraBody: options.extraBody,
      fetch: options.fetch,
      headers: options.headers,
      model,
    }),
    generation,
    model: (): ModelCatalog => models({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      fetch: options.fetch,
      headers: options.headers,
    }),
    speech: (model: string, extraOptions?: Record<string, unknown>): SpeechModel => speech({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      extraBody: extraOptions ? { ...options.extraBody, ...extraOptions } : options.extraBody,
      fetch: options.fetch,
      headers: options.headers,
      model,
    }),
    transcription: (model: string, extraOptions?: Record<string, unknown>): TranscriptionModel => {
      const factory = options.streamingTranscription ? transcriptions : transcriptionsNonStreaming
      return factory({
        apiKey: options.apiKey,
        baseURL: options.baseURL,
        extraBody: extraOptions ? { ...options.extraBody, ...extraOptions } : options.extraBody,
        fetch: options.fetch,
        headers: options.headers,
        model,
      })
    },
  }
}

// TODO: Remove legacy v0 speech adapter once `unspeech` upgrades to xsAI v1 `SpeechModel`.
export interface LegacySpeechProviderResult {
  apiKey?: string
  baseURL: string | URL
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  headers?: HeadersInit
  model: string
  [key: string]: unknown
}

/**
 * Adapts a v0-shaped speech provider (such as `unspeech`) to a v1 SpeechProvider.
 * Preserves any extra methods (such as `voice()`) on the returned object.
 *
 * TODO: Remove this legacy adapter once `unspeech` exports xsAI v1 `SpeechModel` directly.
 */
export function adaptLegacySpeechProvider<
  TExtra = Record<string, unknown>,
  T extends { speech: (model: string, extraOptions?: TExtra) => { apiKey?: string, baseURL: string | URL, fetch?: unknown, headers?: HeadersInit, model: string, [key: string]: unknown } } = { speech: (model: string, extraOptions?: TExtra) => { apiKey?: string, baseURL: string | URL, fetch?: unknown, headers?: HeadersInit, model: string, [key: string]: unknown } },
>(legacy: T): Omit<T, 'speech'> & SpeechProvider {
  return {
    ...legacy,
    speech(model: string, extraOptions?: Record<string, unknown>): SpeechModel {
      const { apiKey, baseURL, fetch: rawFetch, headers, model: resolvedModel, ...extraBody } = legacy.speech(model, extraOptions as TExtra)
      const legacyFetch = typeof rawFetch === 'function'
        ? rawFetch as (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
        : undefined
      const normalizedHeaders = headers ? Object.fromEntries(new Headers(headers).entries()) : undefined
      return speech({
        apiKey,
        baseURL,
        extraBody: Object.keys(extraBody).length > 0 ? extraBody : undefined,
        fetch: legacyFetch
          ? async (request: Request) => {
            const body = request.body ? await request.clone().text() : undefined
            return legacyFetch(request.url, {
              body,
              headers: request.headers,
              method: request.method,
              signal: request.signal,
            })
          }
          : undefined,
        headers: normalizedHeaders,
        model: resolvedModel,
      })
    },
  }
}
