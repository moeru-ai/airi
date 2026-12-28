import type { Provider } from '@xsai-ext/providers/core'
import type { LanguageModel, LanguageModelOptions, Message, TextPart } from '@xsai/text'
import type { MessagesCacheControl } from '@xsai/text-messages'

import type { ChatReasoningCapability, ChatReasoningChoice, ChatRequestOptions, GenerationRequest, ModelInfo, ModelReasoning } from '../../../types'

import anthropicData from '@xsai-ext/providers-data/anthropic'

import { errorMessageFrom } from '@moeru/std'
import { z } from 'zod'

import { anthropicProtocols, generationProtocolOptions } from '../../../generation'
import { withCatalogDetails } from '../../../model-catalog'
import { catalogReasoning, resolveReasoning } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'
import { retryWrittenCalls } from './text-call-retry'

const OFFICIAL_BASE_URL = 'https://api.anthropic.com/v1/'

const anthropicConfigSchema = z.object({
  api: z.enum(anthropicProtocols.supportedProtocols).default(anthropicProtocols.defaultProtocol),
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(OFFICIAL_BASE_URL),
})

type AnthropicConfig = z.input<typeof anthropicConfigSchema>

const { 'claude-opus-5-5': opus, 'claude-sonnet-5-5': sonnet } = anthropicData.models

/** The snapshot types its models by their ids. As a generic catalog, a model id that it does not list reads as undefined. */
const catalog: Provider = {
  ...anthropicData,
  models: {
    ...anthropicData.models,
    // NOTICE:
    // The snapshot does not list the 5.6 models, and a request then asks for no thinking summary and no effort.
    // They take the limits and request rules of the 5.5 models. Only the default effort of Sonnet differs.
    // Source: @xsai-ext/providers-data 1.0.0-beta.15, https://platform.claude.com/docs/en/build-with-claude/effort
    // Removal condition: the snapshot lists both models.
    'claude-opus-5-6': { ...opus, id: 'claude-opus-5-6', name: 'Claude Opus 5.6' },
    'claude-sonnet-5-6': {
      ...sonnet,
      id: 'claude-sonnet-5-6',
      name: 'Claude Sonnet 5.6',
      capabilities: {
        ...sonnet.capabilities,
        reasoning: { ...sonnet.capabilities?.reasoning, supported: true, default: { type: 'effort', value: 'medium' } },
      },
    },
  },
}

/**
 * Whether the catalog gives the model a default effort. These models think adaptively when a request names no thinking,
 * and the API hides the text of the thinking unless the request asks for a summary.
 * https://platform.claude.com/docs/en/build-with-claude/thinking
 */
function thinksByDefault(model: string) {
  const byDefault = catalog.models[model]?.capabilities?.reasoning?.default
  return typeof byDefault === 'object' && byDefault !== null && 'type' in byDefault && byDefault.type === 'effort'
}

/**
 * Whether a request can name an effort level with adaptive thinking. A model that lists levels and no token budget
 * thinks only adaptively. The catalog lists a token budget for models that take extended thinking, and some of them
 * reject adaptive thinking, as Claude Opus 4.5 does. So such a model gets no levels.
 */
function takesLevels(model: string) {
  const thinking = catalog.models[model]?.capabilities?.reasoning
  return thinksByDefault(model) || (Boolean(thinking?.effort?.length) && thinking?.budget === undefined)
}

/** The choices of a model without levels, and of every model on Chat Completions, which ignores the effort. */
const NO_CHOICES: ModelReasoning = Object.freeze({ choices: [] })

const levelsOf = catalogReasoning(catalog)
/** The thinking controls of Claude models. Other endpoints that serve Claude, such as the Anthropic Compatible provider, share them. */
export const anthropicReasoning: ChatReasoningCapability = {
  of: (model, config) => (config?.api ?? anthropicProtocols.defaultProtocol) === 'messages' && takesLevels(model) ? levelsOf(model) : NO_CHOICES,
}

/**
 * The thinking field of a request. A level turns adaptive thinking on for a model that does not think by default. A
 * model that thinks by default asks for the summary, so the chat shows the thinking.
 */
function thinkingOf(model: string, choice: ChatReasoningChoice | undefined) {
  if (choice === 'disabled')
    return { type: 'disabled' as const }
  if ((choice !== undefined && choice !== 'enabled') || thinksByDefault(model))
    return { type: 'adaptive' as const, display: 'summarized' as const }
  return undefined
}

/** The smallest output limit of the catalog. The Messages API needs a limit, and each model of the catalog accepts this one. */
const SHARED_OUTPUT_LIMIT = Math.min(...Object.values(catalog.models).map(model => model.limit?.output ?? Number.POSITIVE_INFINITY))

/**
 * Whether the arguments of a stored tool call read as JSON. The Messages adapter parses stored tool arguments as JSON,
 * and one broken call fails every later request of the chat. A cut reply can store such a call.
 */
function hasJsonArguments(text: string) {
  try {
    JSON.parse(text)
    return true
  }
  catch {
    return text === ''
  }
}

function repairToolCalls(message: Message): Message {
  if (message.role !== 'assistant' || typeof message.content === 'string')
    return message
  return {
    ...message,
    content: message.content.map(part => part.type === 'tool-call' && !hasJsonArguments(part.arguments) ? { ...part, arguments: '{}' } : part),
  }
}

/** The index of the last message of the owner. Tool results also go in user messages, so they do not start a turn. */
function turnStartOf(input: readonly Message[]) {
  return input.findLastIndex(message => message.role === 'user'
    && (typeof message.content === 'string' || message.content.some(part => part.type !== 'tool-result')))
}

/** Each breakpoint keeps its entry for the default five minutes of the API. */
const CACHE_CONTROL: MessagesCacheControl = Object.freeze({ type: 'ephemeral' })

/** Only a text part takes a breakpoint, and the API answers a breakpoint on empty text with an error. */
function takesBreakpoint(part: { text?: unknown, type: string }): part is TextPart {
  return part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== ''
}

/**
 * A copy of the message with a breakpoint on its last text that is not empty, or undefined without such text. The
 * context of core-agent gives the same parts to each step of a turn, so the breakpoint goes on a copy.
 */
function withBreakpoint(message: Message): Message | undefined {
  if (typeof message.content === 'string' ? message.content.trim() === '' : !message.content.some(takesBreakpoint))
    return undefined
  const marked = structuredClone(message)
  if (typeof marked.content === 'string')
    marked.content = [{ text: marked.content, type: 'text' }]
  const part = marked.content.findLast(takesBreakpoint)
  if (part)
    part.providerMetadata = { ...part.providerMetadata, messages: { ...part.providerMetadata?.messages, cacheControl: CACHE_CONTROL } }
  return marked
}

/**
 * Puts cache breakpoints where the prefix stays the same in later requests. The API caches the prefix through each
 * breakpoint, and a later request with the same prefix reads it.
 *
 * - The last leading system message closes the tools and the system prompt. A memory or character edit changes them.
 * - The last text before the current turn closes the history. The current turn is not stable: the request adds the
 *   runtime context to the last message of the owner, and the next turn leaves out the thinking of this turn.
 *
 * The request-level breakpoint of `fitRequest` covers the steps of the current turn.
 */
function markCacheBreakpoints(input: Message[]): Message[] {
  const marked = [...input]
  const firstTurn = input.findIndex(message => message.role !== 'system')
  const systemEnd = (firstTurn < 0 ? input.length : firstTurn) - 1
  const system = systemEnd >= 0 ? withBreakpoint(input[systemEnd]) : undefined
  if (system)
    marked[systemEnd] = system
  // A message without text, for example a reply that only calls tools, takes no breakpoint. An earlier message closes a shorter prefix.
  for (let index = turnStartOf(input) - 1; index > systemEnd; index--) {
    const message = withBreakpoint(input[index])
    if (message) {
      marked[index] = message
      break
    }
  }
  return marked
}

/**
 * The API binds each thinking block to the conversation before it, and AIRI writes the context of each turn anew. So a
 * block of an earlier turn fails as bound to a different conversation. The request keeps the thinking of the current
 * turn, which its tool calls need, and leaves out the thinking of the turns before the last message of the owner.
 * A reply that held only thinking goes out whole, because the API refuses a message without content.
 */
function dropEarlierThinking(input: Message[]): Message[] {
  const turnStart = turnStartOf(input)
  return input.flatMap((message, index) => {
    if (index > turnStart || message.role !== 'assistant' || typeof message.content === 'string')
      return [message]
    const content = message.content.filter(part => part.type !== 'reasoning')
    return content.length > 0 ? [{ ...message, content }] : []
  })
}

/**
 * The API names a thinking block that fails its prefix check with this text. The rest of the message can change.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation
 */
const BOUND_ELSEWHERE = 'The block is bound to a different conversation'

/**
 * Asks the API to drop the thinking blocks that fail the prefix check, for one request after that error.
 *
 * AIRI reads the system prompt and the tools again before each step of a turn. A tool that writes a memory or edits the
 * character changes them, and the thinking of the earlier steps in the turn then fails. The setting needs adaptive
 * thinking. With thinking off, the request keeps the error.
 */
function dropUnboundThinking(options: LanguageModelOptions): LanguageModelOptions | undefined {
  if (options.providerOptions?.messages?.thinking?.type !== 'adaptive')
    return undefined
  // NOTICE:
  // The thinking type of @xsai/text-messages has no `block_binding`, and the adapter sends `thinking` as given.
  // A spread value at the typed field passes the type check with the extra key.
  // Source: MessagesThinkingConfig in @xsai/text-messages 1.0.0-beta.15.
  // Removal condition: the adapter types `block_binding`.
  const thinking = { ...options.providerOptions.messages.thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' } }
  return {
    ...options,
    providerOptions: {
      ...options.providerOptions,
      messages: {
        ...options.providerOptions.messages,
        betas: [...(options.providerOptions.messages.betas ?? []), 'thinking-binding-controls-2026-08-01'],
        thinking,
      },
    },
  }
}

/**
 * Fits one request to the rules of the Messages API for this model, as the catalog gives them.
 *
 * - The API needs an output limit. A request without one takes the limit of the model.
 * - Strict tools follow a smaller JSON Schema there, and a schema outside it fails the request. The tools go without
 *   \`strict\`, as on the Chat Completions endpoint, which ignores it.
 * - A model without forced tool choices answers a forced choice with an error, so the request lets it choose.
 * - A model without sampling settings answers temperature or top P with an error, so the request leaves them out.
 * - The request caches its prefix. See `markCacheBreakpoints` for the breakpoints in the input. The request-level
 *   breakpoint goes after the last part, so each step of a tool loop reads the steps before it.
 */
function fitRequest(model: string, options: LanguageModelOptions): LanguageModelOptions {
  const entry = catalog.models[model]
  const forced = options.toolChoice === 'required' ? 'required' : typeof options.toolChoice === 'object' ? 'tool' : undefined
  return {
    ...options,
    input: typeof options.input === 'string' ? options.input : markCacheBreakpoints(dropEarlierThinking(options.input.map(repairToolCalls))),
    maxOutputTokens: options.maxOutputTokens ?? entry?.limit?.output ?? SHARED_OUTPUT_LIMIT,
    providerOptions: {
      ...options.providerOptions,
      messages: { ...options.providerOptions?.messages, cacheControl: CACHE_CONTROL },
    },
    temperature: entry?.capabilities?.temperature === false ? undefined : options.temperature,
    toolChoice: forced && entry?.routes.messages?.capabilities?.tools?.choice?.includes(forced) === false ? 'auto' : options.toolChoice,
    tools: options.tools?.map(({ strict: _strict, ...tool }) => tool),
    topP: entry?.capabilities?.top_p === false ? undefined : options.topP,
  }
}

/** Sends a request. One that offers tools also catches a call that Claude writes as text. */
function sendWithTools(options: LanguageModelOptions, send: () => ReturnType<LanguageModel>) {
  const tools = options.toolChoice === 'none' ? [] : options.tools?.flatMap(tool => 'name' in tool ? [tool.name] : []) ?? []
  return tools.length ? retryWrittenCalls(async () => send(), tools) : send()
}

/**
 * Builds a provider that fits each Messages request to the Claude catalog. A proxy can serve model IDs of its own. A
 * model that the catalog does not list goes to the base URL of the config, with the shared output limit.
 */
export function createAnthropic(config: Partial<AnthropicConfig>) {
  const provider = createCatalogProvider(catalog, {
    apiKey: config.apiKey,
    baseURL: config.baseUrl ?? OFFICIAL_BASE_URL,
    // The window of the app is a browser, and the API serves a browser only with this header.
    headers: { 'anthropic-dangerous-direct-browser-access': 'true' },
    protocol: config.api ?? anthropicProtocols.defaultProtocol,
  })

  const generation = (model: string, options?: ChatRequestOptions): GenerationRequest => {
    const request = provider.generation(model)
    // The Chat Completions endpoint ignores the effort and returns no thinking, so a request there names neither.
    if (request.protocol !== 'messages')
      return { ...request, model: modelOptions => sendWithTools(modelOptions, async () => request.model(modelOptions)) }
    const choice = options && resolveReasoning(anthropicReasoning.of(model, config), options.reasoning)
    const level = choice !== undefined && choice !== 'disabled' && choice !== 'enabled' ? choice : undefined
    const thinking = thinkingOf(model, choice)
    const send = async (fittedOptions: LanguageModelOptions) => {
      try {
        return await request.model(fittedOptions)
      }
      catch (error) {
        // The API rejects the request before it streams, so the second request repeats no output.
        const retry = errorMessageFrom(error)?.includes(BOUND_ELSEWHERE) ? dropUnboundThinking(fittedOptions) : undefined
        if (!retry)
          throw error
        return await request.model(retry)
      }
    }
    const fitted: LanguageModel = modelOptions => sendWithTools(modelOptions, () => send(fitRequest(model, modelOptions)))
    return {
      ...request,
      config: {
        ...request.config,
        ...(level ? { reasoningEffort: level } : {}),
        ...(thinking ? { providerOptions: { messages: { thinking } } } : {}),
      },
      model: fitted,
    }
  }

  return { ...provider, chat: generation, generation }
}

export const providerAnthropic = defineProvider<AnthropicConfig, 'anthropic'>({
  id: 'anthropic',
  order: 6,
  name: 'Anthropic',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.anthropic.title'),
  description: 'anthropic.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.anthropic.description'),
  tasks: ['chat'],
  capabilities: { chat: { generation: anthropicProtocols, reasoning: anthropicReasoning } },
  icon: 'i-lobe-icons:claude',
  iconColor: 'i-lobe-icons:claude-color',

  createProviderConfig: ({ t }) => anthropicConfigSchema.extend({
    api: anthropicConfigSchema.shape.api.meta({
      type: 'select',
      options: generationProtocolOptions(anthropicProtocols),
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.description'),
    }),
    apiKey: anthropicConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: anthropicConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider: createAnthropic,

  extraMethods: {
    listModels: async (config, _provider, contextOptions) => withCatalogDetails([
      {
        id: 'claude-haiku-5-5',
        name: 'Claude Haiku 5.5',
        provider: 'anthropic',
        description: contextOptions?.t('settings.pages.providers.provider.anthropic.models.haiku.description'),
        contextLength: 1_000_000,
      },
      {
        id: 'claude-sonnet-5-6',
        name: 'Claude Sonnet 5.6',
        provider: 'anthropic',
        description: contextOptions?.t('settings.pages.providers.provider.anthropic.models.sonnet.description'),
        contextLength: 1_000_000,
      },
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        provider: 'anthropic',
        description: contextOptions?.t('settings.pages.providers.provider.anthropic.models.sonnet.description'),
        contextLength: 1_000_000,
      },
      {
        id: 'claude-opus-5-6',
        name: 'Claude Opus 5.6',
        provider: 'anthropic',
        description: contextOptions?.t('settings.pages.providers.provider.anthropic.models.opus.description'),
        contextLength: 1_000_000,
      },
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        provider: 'anthropic',
        description: contextOptions?.t('settings.pages.providers.provider.anthropic.models.opus.description'),
        contextLength: 1_000_000,
      },
      {
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2',
        provider: 'anthropic',
        description: contextOptions?.t('settings.pages.providers.provider.anthropic.models.fable.description'),
        contextLength: 1_000_000,
      },
    ] satisfies ModelInfo[], config.baseUrl ?? OFFICIAL_BASE_URL, { provider: catalog, baseURL: OFFICIAL_BASE_URL }),
  },
  validationRequiredWhen(config) {
    return !!config.apiKey?.trim()
  },
  validators: {
    ...createOpenAICompatibleValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ChatCompletions],
      additionalHeaders: {
        'anthropic-dangerous-direct-browser-access': 'true',
      },
    }),
  },
})
