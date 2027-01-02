import type { GenerationCapabilities, GenerationRequest, HostedWebSearch } from './types'

interface GenerationProtocolDefinition {
  /** The protocol name shown in provider settings. */
  label: string
}

/** Metadata for every wire protocol that AIRI can use for text generation. */
export const generationProtocolDefinitions = {
  'chat-completions': { label: 'Chat Completions' },
  'responses': { label: 'Responses API' },
  'messages': { label: 'Messages API' },
} as const satisfies Record<GenerationRequest['protocol'], GenerationProtocolDefinition>

/** Builds selector options in the order declared by a provider capability. */
export function generationProtocolOptions(capabilities: GenerationCapabilities) {
  return capabilities.supportedProtocols.map(protocol => ({
    label: generationProtocolDefinitions[protocol].label,
    value: protocol,
  }))
}

/** The protocol list is shared by runtime defaults and the provider editor. */
export const openAIProtocols = {
  supportedProtocols: ['responses', 'chat-completions'],
  defaultProtocol: 'responses',
  // https://developers.openai.com/api/docs/guides/tools-web-search
  webSearch: { tools: { responses: { type: 'web_search' } }, endpoints: ['https://api.openai.com/v1'] },
} as const satisfies GenerationCapabilities

/** xAI serves web search only on its Responses API. https://docs.x.ai/developers/tools/web-search */
export const xaiProtocols = {
  supportedProtocols: ['responses', 'chat-completions'],
  defaultProtocol: 'responses',
  webSearch: { tools: { responses: { type: 'web_search' } }, endpoints: ['https://api.x.ai/v1'] },
} as const satisfies GenerationCapabilities

/**
 * OpenRouter runs its own search server tool. Its Responses API is in beta, so Chat Completions stays the default.
 * https://openrouter.ai/docs/guides/features/server-tools/web-search
 */
export const openRouterProtocols = {
  supportedProtocols: ['chat-completions', 'responses'],
  defaultProtocol: 'chat-completions',
  webSearch: { tools: { responses: { type: 'openrouter:web_search' } }, endpoints: ['https://openrouter.ai/api/v1'] },
} as const satisfies GenerationCapabilities

/**
 * Claude answers on its own Messages API. A gateway that serves only Chat Completions can keep that protocol.
 * The basic search tool works on every Claude model without code execution. `max_uses` bounds the searches of one turn.
 * https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
 */
export const anthropicProtocols = {
  supportedProtocols: ['messages', 'chat-completions'],
  defaultProtocol: 'messages',
  webSearch: {
    tools: { messages: { type: 'web_search_20250305', name: 'web_search', max_uses: 5 } },
    endpoints: ['https://api.anthropic.com/v1'],
  },
} as const satisfies GenerationCapabilities

/**
 * Alibaba Cloud Model Studio turns on search with `enable_search` on Chat Completions and with `web_search` on Responses.
 * Responses supports fewer Qwen models, so Chat Completions stays the default.
 * https://help.aliyun.com/zh/model-studio/web-search
 */
export const alibabaProtocols = {
  supportedProtocols: ['chat-completions', 'responses'],
  defaultProtocol: 'chat-completions',
  webSearch: {
    tools: { responses: { type: 'web_search' } },
    chatBody: { enable_search: true },
    endpoints: ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
  },
} as const satisfies GenerationCapabilities

/** An endpoint that copies the Messages API, for example a proxy that serves only `/v1/messages`. */
export const anthropicCompatibleProtocols = {
  supportedProtocols: ['messages'],
  defaultProtocol: 'messages',
} as const satisfies GenerationCapabilities

export const compatibleProtocols = {
  supportedProtocols: ['chat-completions', 'responses'],
  defaultProtocol: 'chat-completions',
} as const satisfies GenerationCapabilities

/**
 * Whether a Responses endpoint accepts `input_audio` parts in user messages.
 *
 * OpenRouter documents audio input for `/api/v1/responses`, in `wav` and `mp3`. The OpenAI Responses API rejects
 * audio, so other endpoints get the transcript of a voice message instead.
 * https://openrouter.ai/docs/guides/overview/multimodal/audio
 */
export function supportsResponsesAudioInputEndpoint(baseURL: string | URL): boolean {
  try {
    const endpoint = new URL(baseURL)
    return endpoint.origin === 'https://openrouter.ai' && /^\/api\/v1\/?$/.test(endpoint.pathname)
  }
  catch {
    return false
  }
}

function withoutTrailingSlash(pathname: string) {
  return pathname.replace(/\/+$/, '')
}

/** Provider drafts can contain incomplete URLs. Only the provider's own endpoints advertise hosted search. */
export function isWebSearchEndpoint(search: HostedWebSearch, baseURL: string | URL): boolean {
  try {
    const endpoint = new URL(baseURL)
    return search.endpoints.some((candidate) => {
      const expected = new URL(candidate)
      return endpoint.origin === expected.origin && withoutTrailingSlash(endpoint.pathname) === withoutTrailingSlash(expected.pathname)
    })
  }
  catch {
    return false
  }
}

/** Whether a protocol has a search declaration in the hosted search of a provider. */
export function declaresWebSearch(search: HostedWebSearch, protocol: GenerationRequest['protocol']): boolean {
  return protocol === 'chat-completions' ? search.chatBody !== undefined : search.tools?.[protocol] !== undefined
}

/** Whether the saved protocol and endpoint of a provider can turn on its hosted search. */
export function webSearchAvailable(capabilities: GenerationCapabilities, config: { api?: string, baseUrl?: string } | undefined, defaultBaseURL: string): boolean {
  const search = capabilities.webSearch
  const protocol = (config?.api ?? capabilities.defaultProtocol) as GenerationRequest['protocol']
  return search !== undefined && declaresWebSearch(search, protocol) && isWebSearchEndpoint(search, config?.baseUrl || defaultBaseURL)
}

/**
 * Resolves the hosted search of one request endpoint.
 *
 * Returns:
 * - The search declaration when the user did not turn search off and the request goes to one of the provider's endpoints.
 * - `undefined` otherwise.
 */
export function resolveWebSearch(capabilities: GenerationCapabilities, enabled: boolean | undefined, baseURL: string | URL): HostedWebSearch | undefined {
  const search = capabilities.webSearch
  if (!search || enabled === false || !isWebSearchEndpoint(search, baseURL))
    return undefined
  return search
}
