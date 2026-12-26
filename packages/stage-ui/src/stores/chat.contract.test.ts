import type { ChatOrchestratorSessionPort, Conversation, Message, StreamOptions, Turn } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { TraceRecord, TraceSpanBegin, TraceSpanEnd } from '@proj-airi/trace-kit'
import type { Tool, ToolExecuteOptions } from '@xsai/text'
import type { SyncedPiniaRuntime } from 'pinia-plugin-synced'

import type { McpExecutionOptions } from '../tools/mcp'
import type { ChatHistoryItem, StreamingAssistantMessage } from '../types/chat'
import type { ChatSessionMeta } from '../types/chat-session'
import type { LlmStreamOptions } from './ai/chat-llm/llm'

import { errorMessageFrom } from '@moeru/std'
import { conversationToChatMessages, streamFrom } from '@proj-airi/core-agent'
import { createOpenAICompatibleProvider } from '@proj-airi/provider-inference'
import { ATTR_GEN_AI_CONVERSATION_ID, ATTR_GEN_AI_OPERATION_NAME, ATTR_GEN_AI_TOOL_NAME } from '@proj-airi/trace-kit'
import { AgentAttributes, AgentIdKeys, AgentNames } from '@proj-airi/trace-kit/agent'
import { VoiceIdKeys } from '@proj-airi/trace-kit/voice'
import { HttpError } from '@xsai/shared'
import { chat } from '@xsai/text-chat'
import { createPinia, defineStore, disposePinia, setActivePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, nextTick, reactive, ref, toRaw } from 'vue'

import { configureTraceTransport } from '../composables/use-trace'
import { memoryRepo } from '../database/repos/memory.repo'
import { recipesRepo } from '../database/repos/recipes.repo'
import { CONVERSATION_COMPACT_FLAG } from '../libs/feature-flags'
import { getAnalytics } from '../libs/product-signals'
import {
  AIRI_CHAT_APP_SURFACE_HEADER,
  AIRI_CHAT_ROUND_ID_HEADER,
  AIRI_CHAT_SESSION_ID_HEADER,
} from '../libs/product-signals/headers'
import { getSpeechBusContext, voicePaymentRequired } from '../services/speech/bus'
import { composeAskQuestionsPrompt } from '../tools/ask-questions'
import { composeDrawCardPrompt } from '../tools/draw-card'
import { composeMemoryPrompt } from '../tools/memory'
import { composeRecipeProposalPrompt } from '../tools/propose-recipe'
import { useChatStore } from './chat'
import { CHAT_FORMAT_RULES } from './chat/prompt-recipe'
import { characterMembersOfMeta } from './chat/session-members'
import { useContextObservabilityStore } from './devtools/context-observability'
import { useFeatureFlagsStore } from './feature-flags'
import { useMemoryStore } from './memory'
import { useConsciousnessSettingsStore } from './modules/consciousness-settings'
import { useStickersStore } from './modules/stickers'
import { useRecipesStore } from './recipes'

const traceRecords: TraceRecord[] = []
let stopTraceTransport: (() => void) | undefined

function spanBegins(name: string) {
  return traceRecords.filter((record): record is TraceSpanBegin => record.type === 'span.begin' && record.name === name)
}

function spanEnds(spanId: string) {
  return traceRecords.filter((record): record is TraceSpanEnd => record.type === 'span.end' && record.spanId === spanId)
}

const llmStreamMock = vi.fn()
const trackFirstMessageMock = vi.fn()
const chatAnalyticsMocks = vi.hoisted(() => ({
  trackMessageRound: vi.fn(),
  trackMessageRoundFailed: vi.fn(),
}))
const redundantChatAnalyticsMocks = vi.hoisted(() => ({
  trackAssistantResponseCompleted: vi.fn(),
  trackChatFailed: vi.fn(),
  trackChatStarted: vi.fn(),
  trackFeatureUsed: vi.fn(),
}))
const ingestContextMessageMock = vi.fn()
const getContextsSnapshotMock = vi.fn()
const createRuntimePromptContextMock = vi.fn()
const createMinecraftContextMock = vi.fn()
const createUserAccountContextMock = vi.fn()
const persistSessionMessagesMock = vi.fn()
const persistAssistantMessageMock = vi.fn()
const forkSessionMock = vi.fn()
const createSessionMock = vi.fn()
const loadSessionMock = vi.fn()
const deleteSessionsMock = vi.fn()
const initializeSessionMock = vi.fn()
const disposeSessionMock = vi.fn()
const ensureCurrentSessionMock = vi.fn()
const getChatProviderInstanceMock = vi.fn()
const getToolsByNamesMock = vi.fn<(names: string[]) => Tool[]>()
const visionMocks = vi.hoisted(() => ({ configured: false, model: 'system', runInference: vi.fn(), useForToolImages: true }))
/** A catalog model can omit its abilities, as most provider catalogs do. */
interface CatalogModel { id: string, inputModalities?: string[], contextLength?: number, metadata: { abilities?: { vision: boolean }, maxOutput?: number } }
const consciousnessModels = vi.hoisted(() => ({ value: [{ id: 'gpt-test', metadata: { abilities: { vision: false } } }] as CatalogModel[] }))

const activeSessionIdRef = ref('session-1')
const activeProviderRef = ref('mock-provider')
const cardSelections = new Map<string, { provider: string, model: string }>()
const activeModelRef = ref('gpt-test')
const chatReadyRef = computed(() => !!activeProviderRef.value && !!activeModelRef.value)
const streamingMessageRef = ref<StreamingAssistantMessage>({ role: 'assistant', content: '', slices: [], tool_results: [] })
// The chat session store keeps messages in reactive state, so the mock does too.
const sessionMessages = reactive<Record<string, ChatHistoryItem[]>>({})
const sessionMetas = reactive<Record<string, ChatSessionMeta>>({})
let currentGeneration = 1

vi.mock('../composables', () => ({
  getConversationAnalyticsSurface: () => 'web',
}))

vi.mock('./chat/context-providers', () => ({
  createMinecraftContext: () => createMinecraftContextMock(),
  createRuntimePromptContext: (prompt: string) => createRuntimePromptContextMock(prompt),
  createUserAccountContext: () => createUserAccountContextMock(),
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    locale: ref('en'),
    t: (key: string) => key,
    te: () => true,
  }),
}))

vi.mock('./chat/context-store', () => ({
  useChatContextStore: () => ({
    initialize: vi.fn(),
    dispose: vi.fn(),
    ingestContextMessage: ingestContextMessageMock,
    getContextsSnapshot: getContextsSnapshotMock,
  }),
}))

// IndexedDB is a browser boundary. Browser tests exercise the real sticker and recipe repositories.
vi.mock('../database/repos/chat-assets.repo')
vi.mock('../database/repos/chat-sessions.repo', () => ({
  chatSessionsRepo: { getTaskScope: vi.fn(async () => null), saveContextComposition: vi.fn(async () => {}) },
}))
vi.mock('../database/repos/memory.repo')
vi.mock('../database/repos/recipes.repo')

vi.mock('../database/repos/stickers.repo', () => ({
  stickersRepo: { read: async () => ({ records: [], images: [] }) },
}))

vi.mock('./modules/vision', () => ({
  useVisionStore: () => ({
    get configured() {
      return visionMocks.configured
    },
    get enabled() {
      return visionMocks.configured
    },
    activeProvider: 'apple-vision',
    get activeModel() {
      return visionMocks.model
    },
    useForChat: true,
    get useForToolImages() {
      return visionMocks.useForToolImages
    },
  }),
}))

vi.mock('../composables/vision/use-vision-inference', () => ({
  useVisionInference: () => ({ runVisionInference: visionMocks.runInference }),
}))

vi.mock('./chat/session-store', () => ({
  useChatSessionStore: defineStore('chat-session', () => ({
    activeSessionId: activeSessionIdRef,
    sessionMessages,
    sessionMetas,
    characterMembersOf: (sessionId: string) => characterMembersOfMeta(sessionMetas[sessionId]),
    storeMessage: async (sessionId: string, message: ChatHistoryItem & { id: string }) => {
      if (message.role === 'assistant')
        await persistAssistantMessageMock(sessionId, message)
      const messages = sessionMessages[sessionId] ?? []
      const index = messages.findIndex(item => item.id === message.id)
      sessionMessages[sessionId] = index < 0 ? [...messages, message] : messages.with(index, message)
    },
    updateUserMessage: async (sessionId: string, messageId: string, fields: Partial<ChatHistoryItem>) => {
      sessionMessages[sessionId] = (sessionMessages[sessionId] ?? []).map(message => message.id === messageId ? { ...toRaw(message), ...fields } as ChatHistoryItem : message)
    },
    replaceSessionHistory: async (sessionId: string, messages: ChatHistoryItem[]) => {
      sessionMessages[sessionId] = messages
      await persistSessionMessagesMock(sessionId)
    },
    // The real store records the deletions of a retry cut here. The contract tests read no deletion records.
    settleProvisionalDeletions: async () => {},
    commitUserMessage: (async (sessionId, message) => {
      sessionMessages[sessionId] ??= []
      const existing = sessionMessages[sessionId].some(item => item.id === message.id)
      if (!existing)
        sessionMessages[sessionId].push(message)
      await persistSessionMessagesMock(sessionId)
      return { status: existing ? 'existing' : 'inserted', messageId: message.id }
    }) satisfies ChatOrchestratorSessionPort['commitUserMessage'],
    clearSessionMessages: async (sessionId: string) => {
      sessionMessages[sessionId] = []
    },
    getSessionMessages: (sessionId: string) => sessionMessages[sessionId] ?? [],
    getSessionMessagesIfLoaded: (sessionId: string) => sessionMessages[sessionId],
    loadSession: loadSessionMock,
    deleteSessions: deleteSessionsMock,
    initialize: initializeSessionMock,
    dispose: disposeSessionMock,
    ensureCurrentSession: ensureCurrentSessionMock,
    persistSessionMessages: persistSessionMessagesMock,
    getSessionGeneration: () => currentGeneration,
    setSessionMessages: (sessionId: string, messages: ChatHistoryItem[]) => {
      sessionMessages[sessionId] = messages
    },
    forkSession: forkSessionMock,
    createSession: createSessionMock,
    deleteMessage: async ({ sessionId, messageId }: { sessionId: string, messageId: string }) => {
      sessionMessages[sessionId] = (sessionMessages[sessionId] ?? []).filter(message => message.id !== messageId)
    },
    // Cloud sync surface used by `chat.ts performSend`. Mocked as a no-op so
    // the orchestrator contract tests do not need a real WS / cloud mapper.
    pushMessageToCloud: vi.fn().mockResolvedValue(undefined),
  })),
}))

vi.mock('./chat/stream-store', () => ({
  useChatStreamStore: defineStore('chat-stream', () => ({
    streamingMessage: streamingMessageRef,
    activeTurns: [],
    updateActiveTurns: vi.fn(),
  })),
}))

vi.mock('./ai/chat-llm/llm', () => ({
  useLLM: () => ({
    stream: llmStreamMock,
  }),
}))

vi.mock('./ai/chat-llm/tools', () => ({
  useLlmToolsStore: () => ({
    activeTools: [],
    getToolsByNames: (...names: string[]) => getToolsByNamesMock(names),
    tools: [{ name: 'computer_use', inputSchema: { schema: { type: 'object', properties: {} } }, requiresExplicitSelection: true }],
  }),
}))

vi.mock('./ai/chat-llm/toolset-prompts', () => ({
  useLlmToolsetPromptsStore: () => ({
    activeToolsetPrompt: 'Plugin toolset guidance.',
  }),
}))

// The chat vision decision reads the catalog of the chat provider of the session character.
vi.mock('./providers/provider', async (importOriginal) => {
  const original = await importOriginal<typeof import('./providers/provider')>()
  return { ...original, useProviderStore: () => ({ getModelsForProvider: () => consciousnessModels.value }) }
})

vi.mock('./modules/consciousness', () => ({
  useConsciousnessStore: defineStore('consciousness', () => ({
    activeModel: activeModelRef,
    activeProvider: activeProviderRef,
    chatReady: chatReadyRef,
    providerModels: consciousnessModels.value,
    getModelsForProvider: async () => consciousnessModels.value,
    getChatProviderInstance: (providerId: string) => getChatProviderInstanceMock(providerId, {
      reasoning: useConsciousnessSettingsStore().reasoning ? 'enabled' : 'disabled',
    }),
  })),
}))

const hearingMocks = vi.hoisted(() => ({ enabled: false, configured: true, transcribe: vi.fn() }))

vi.mock('./modules/hearing', () => ({
  useHearingStore: () => ({
    get enabled() { return hearingMocks.enabled },
    get configured() { return hearingMocks.configured },
    activeTranscriptionProvider: 'speech-provider',
    activeTranscriptionModel: 'whisper',
    createTranscriber: () => ({ transcribe: hearingMocks.transcribe }),
  }),
}))

const cardPrompt = vi.hoisted(() => ({ value: 'system prompt' }))

vi.mock('./modules/airi-card', () => ({
  useAiriCardStore: () => ({
    activeCard: undefined,
    activeCardId: 'default',
    getSystemPrompt: () => cardPrompt.value,
    ensureLive2DModelControlsForCharacter: async () => {},
    getCard: () => ({ extensions: { airi: {} } }),
    getModules: (id: string) => ({
      consciousness: cardSelections.get(id) ?? { provider: activeProviderRef.value, model: activeModelRef.value },
      vision: { provider: visionMocks.configured ? 'vision-provider' : '', model: visionMocks.configured ? visionMocks.model : '' },
    }),
  }),
}))

vi.mock('./modules/artistry-autonomous', () => ({
  useAutonomousArtistryStore: () => ({
    runArtistTask: vi.fn(),
  }),
}))

// The chat orchestrator instantiates the web-search store for its side effect
// (registering the web-search toolset prompt); stub it so the contract test does
// not pull in the real store's toolset-prompt watcher.
vi.mock('./modules/web-search', () => ({
  useWebSearchStore: () => ({}),
}))

const provider: GenerationProvider = {
  generation: model => ({ protocol: 'chat-completions', model: chat({ baseURL: 'https://example.com/', model }), config: { model, baseURL: 'https://example.com/' } }),
}

function nativeCompactFixture(prefix = 'fixture'): Conversation {
  return {
    turns: ['old', 'retained-a', 'retained-b'].map(id => ({
      type: 'assistant',
      id: `${prefix}-${id}`,
      status: 'completed',
      rounds: [{
        id: `${prefix}-${id}-round`,
        content: [{ type: 'text', text: id === 'old' ? 'Earlier synthetic observation. '.repeat(9500) : id }],
        toolInvocations: [],
        projectionIssues: [],
      }],
    })),
  }
}

/** An assistant message whose stored tool result holds an original screenshot. */
function storedToolImageMessage(): ChatHistoryItem {
  return {
    role: 'assistant',
    id: 'assistant-1',
    content: '',
    createdAt: 3,
    slices: [],
    tool_results: [],
    generationTranscript: {
      type: 'assistant',
      id: 'assistant-1',
      status: 'completed',
      rounds: [{
        id: 'round-1',
        content: [{ type: 'tool', invocationId: 'invocation-1' }],
        projectionIssues: [],
        toolInvocations: [{ id: 'invocation-1', callId: 'call-1', name: 'computer_use_read_image', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'image', url: 'data:image/png;base64,aW1hZ2U=' }] } }],
      }],
    },
  }
}

describe('chat store contract', () => {
  it('projects old MCP schemas before the production request budget without editing tool receipts', async () => {
    const schema = JSON.stringify([{ serverName: 'fixture', name: 'fixture::read', toolName: 'read', inputSchema: { type: 'object', description: 'schema detail '.repeat(5000) } }])
    const context: Conversation = { turns: [
      { type: 'assistant', id: 'catalog-run', status: 'completed', rounds: [{
        id: 'catalog-run/0',
        content: [{ type: 'tool', invocationId: 'catalog' }],
        projectionIssues: [],
        toolInvocations: [{ id: 'catalog', callId: 'catalog-call', name: 'builtIn_mcpListTools', arguments: '{}', execution: { status: 'succeeded', output: [{ type: 'text', text: schema }] } }],
      }] },
      { type: 'user', id: 'notice', notice: { source: 'host' }, content: [{ type: 'text', text: 'status=unknown; noNewDispatch=false' }] },
    ] }
    const original = structuredClone(context)
    llmStreamMock.mockImplementation(async (model: string, provider: GenerationProvider, _conversation: Conversation, options: LlmStreamOptions) => {
      const projected = await options.prepareConversation!(context, { model, request: provider.generation(model), scope: model, measureContextBytes: value => new TextEncoder().encode(JSON.stringify(value)).byteLength })
      expect(JSON.stringify(projected)).toContain('schemasOmitted')
      expect(JSON.stringify(projected)).not.toContain('schema detail')
      expect(JSON.stringify(projected)).toContain('status=unknown; noNewDispatch=false')
      expect(context).toEqual(original)
      await options.onStreamEvent?.({ type: 'finish' })
    })
    await useChatStore().send({ sessionId: 'session-1', text: 'Continue the fixture.' })
    expect(llmStreamMock).toHaveBeenCalledOnce()
  })

  let activePinia: ReturnType<typeof createPinia> | undefined

  beforeEach(async () => {
    await memoryRepo.clear()
    await recipesRepo.clear()
    cardPrompt.value = 'system prompt'
    activePinia = createPinia()
    setActivePinia(activePinia)
    vi.spyOn(getAnalytics(), 'emit').mockImplementation((event, properties) => {
      switch (event.name) {
        case 'message_round':
          chatAnalyticsMocks.trackMessageRound(properties)
          break
        case 'message_round_failed':
          chatAnalyticsMocks.trackMessageRoundFailed(properties)
          break
        default:
          return false
      }
      return true
    })
    vi.spyOn(getAnalytics(), 'recordFirstMessage').mockImplementation(trackFirstMessageMock)
    llmStreamMock.mockReset()
    hearingMocks.enabled = false
    hearingMocks.configured = true
    hearingMocks.transcribe.mockReset()
    trackFirstMessageMock.mockReset()
    for (const analyticsMock of Object.values(chatAnalyticsMocks))
      analyticsMock.mockReset()
    redundantChatAnalyticsMocks.trackAssistantResponseCompleted.mockReset()
    redundantChatAnalyticsMocks.trackChatFailed.mockReset()
    redundantChatAnalyticsMocks.trackChatStarted.mockReset()
    redundantChatAnalyticsMocks.trackFeatureUsed.mockReset()
    ingestContextMessageMock.mockReset()
    getContextsSnapshotMock.mockReset()
    getContextsSnapshotMock.mockReturnValue({})
    createUserAccountContextMock.mockReset().mockReturnValue(null)
    createRuntimePromptContextMock.mockReset()
    createRuntimePromptContextMock.mockReturnValue(undefined)
    createMinecraftContextMock.mockReset()
    createMinecraftContextMock.mockReturnValue(undefined)
    persistSessionMessagesMock.mockReset()
    persistAssistantMessageMock.mockReset()
    forkSessionMock.mockReset()
    loadSessionMock.mockReset().mockResolvedValue(true)
    createSessionMock.mockReset().mockImplementation(async (characterId: string, options: Partial<ChatSessionMeta>) => {
      const sessionId = `created-${createSessionMock.mock.calls.length}`
      sessionMetas[sessionId] = { sessionId, userId: 'local', characterId, createdAt: 1, updatedAt: 1, ...options }
      sessionMessages[sessionId] = []
      return sessionId
    })
    deleteSessionsMock.mockReset().mockResolvedValue(undefined)
    initializeSessionMock.mockReset().mockResolvedValue(undefined)
    disposeSessionMock.mockReset()
    ensureCurrentSessionMock.mockReset().mockResolvedValue('session-1')
    getChatProviderInstanceMock.mockReset().mockResolvedValue(provider)
    getToolsByNamesMock.mockReset().mockImplementation(names => names.map(name => ({
      name,
      inputSchema: { schema: { type: 'object', properties: {} } },
      execute: vi.fn(async () => 'ok'),
    })))
    visionMocks.configured = false
    visionMocks.model = 'system'
    visionMocks.useForToolImages = true
    visionMocks.runInference.mockReset()
    consciousnessModels.value = [{ id: 'gpt-test', metadata: { abilities: { vision: false } } }]
    stopTraceTransport?.()
    traceRecords.length = 0
    stopTraceTransport = configureTraceTransport({ source: 'test', clock: 'mono:test', runtime: 'test', send: record => traceRecords.push(record) })
    activeSessionIdRef.value = 'session-1'
    activeProviderRef.value = 'mock-provider'
    cardSelections.clear()
    streamingMessageRef.value = { role: 'assistant', content: '', slices: [], tool_results: [] }
    currentGeneration = 1

    for (const key of Object.keys(sessionMessages)) {
      delete sessionMessages[key]
    }
    for (const key of Object.keys(sessionMetas)) {
      delete sessionMetas[key]
    }
    // Voice sends read the character of their session.
    for (const [sessionId, characterId] of [['session-1', 'alice'], ['session-2', 'bob'], ['session-b', 'bob'], ['session-forked', 'alice']])
      sessionMetas[sessionId] = { sessionId, userId: 'local', characterId, createdAt: 1, updatedAt: 1 }

    sessionMessages['session-1'] = [{ role: 'system', content: 'system prompt', createdAt: 1, id: 'system' }]
  })

  afterEach(() => {
    if (activePinia) {
      disposePinia(activePinia)
      activePinia = undefined
    }
  })

  it('starts an existing background Compact only after the foreground tool receipt and history settle', async () => {
    const flags = useFeatureFlagsStore()
    flags.setVariant(CONVERSATION_COMPACT_FLAG.key, 'background')
    flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)

    const history = nativeCompactFixture()
    const original = structuredClone(history)
    const receiptPending = Promise.withResolvers<void>()
    const settleReceipt = Promise.withResolvers<void>()
    const historyWritePending = Promise.withResolvers<void>()
    const settleHistoryWrite = Promise.withResolvers<void>()
    let summaryRequests = 0
    let foregroundRequests = 0
    let nextProjection: Conversation | undefined
    persistAssistantMessageMock.mockImplementationOnce(async () => {
      historyWritePending.resolve()
      await settleHistoryWrite.promise
    })
    llmStreamMock.mockImplementation(async (model: string, provider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      if (options.taskTools) {
        summaryRequests++
        await options.onStreamEvent?.({ type: 'text-delta', text: 'compact-fixture-note' })
        return
      }
      const prepared = await options.prepareConversation!(history, {
        model,
        providerId: options.providerId,
        request: provider.generation(model),
        scope: 'native-compact',
        measureContextBytes: value => new TextEncoder().encode(JSON.stringify(value)).byteLength,
      })
      if (++foregroundRequests === 1) {
        await options.onStreamEvent?.({ type: 'tool-call', toolCallId: 'fixture-call', toolCallType: 'function', toolName: 'fixture', args: '{}' })
        receiptPending.resolve()
        await settleReceipt.promise
        await options.onStreamEvent?.({ type: 'tool-result', toolCallId: 'fixture-call', result: 'exact local receipt' })
      }
      else {
        nextProjection = prepared
      }
      await options.onStreamEvent?.({ type: 'text-delta', text: 'Foreground answer.' })
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const chat = useChatStore()
    const first = chat.send({ sessionId: 'session-1', text: 'Start one ordinary chat turn.' })
    try {
      await receiptPending.promise
      // Give the background scheduler its full quiet window: the unresolved receipt must still win.
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaryRequests).toBe(0)

      settleReceipt.resolve()
      await historyWritePending.promise
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaryRequests).toBe(0)

      settleHistoryWrite.resolve()
      await first
      await vi.waitFor(() => expect(summaryRequests).toBe(1))
      await chat.send({ sessionId: 'session-1', text: 'Continue from that native Compact summary.' })
      expect(JSON.stringify(nextProjection)).toContain('compact-fixture-note')
      expect(summaryRequests).toBe(1)
    }
    finally {
      settleReceipt.resolve()
      settleHistoryWrite.resolve()
      await first
      flags.setPreference(CONVERSATION_COMPACT_FLAG.key, undefined)
    }

    expect(history).toEqual(original)
  })

  it.each(['off', 'synchronous'] as const)('keeps native Compact %s with a regular ingest', async (mode) => {
    const flags = useFeatureFlagsStore()
    expect(flags.isEnabled(CONVERSATION_COMPACT_FLAG.key)).toBe(false)
    if (mode === 'synchronous')
      flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
    let summaries = 0
    llmStreamMock.mockImplementation(async (model: string, provider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      if (options.taskTools) {
        summaries++
        await options.onStreamEvent?.({ type: 'text-delta', text: 'synchronous fixture summary' })
        return
      }
      const projection = await options.prepareConversation!(nativeCompactFixture(), {
        model,
        request: provider.generation(model),
        scope: 'native-mode',
        measureContextBytes: value => new TextEncoder().encode(JSON.stringify(value)).byteLength,
      })
      expect(summaries).toBe(mode === 'off' ? 0 : 1)
      expect(JSON.stringify(projection).includes('synchronous fixture summary')).toBe(mode === 'synchronous')
      await options.onStreamEvent?.({ type: 'finish' })
    })

    try {
      await useChatStore().ingest('Regular chat without a task flag.', { model: 'gpt-test', chatProvider: provider })
      expect(llmStreamMock).toHaveBeenCalledTimes(mode === 'off' ? 1 : 2)
    }
    finally {
      flags.setPreference(CONVERSATION_COMPACT_FLAG.key, undefined)
    }
  })

  it('does not dispatch a cancelled summary or release another while the actual aborted stream is still open', async () => {
    const flags = useFeatureFlagsStore()
    flags.setVariant(CONVERSATION_COMPACT_FLAG.key, 'background')
    flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
    const firstProjected = Promise.withResolvers<void>()
    const releaseActualStream = Promise.withResolvers<void>()
    const summaryPrompts: string[] = []
    llmStreamMock.mockImplementation(async (model: string, provider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
      if (options.taskTools) {
        summaryPrompts.push(JSON.stringify(context))
        await options.onStreamEvent?.({ type: 'text-delta', text: 'fixture note' })
        return
      }
      const session = options.requestCorrelation?.conversationId ?? ''
      await options.prepareConversation!(nativeCompactFixture(session), {
        model,
        request: provider.generation(model),
        scope: 'native-cancel',
        measureContextBytes: value => new TextEncoder().encode(JSON.stringify(value)).byteLength,
      })
      if (session === 'session-1') {
        firstProjected.resolve()
        // This fake transport deliberately ignores cancellation until it really returns.
        await releaseActualStream.promise
      }
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const chat = useChatStore()
    const sendA = chat.send({ sessionId: 'session-1', messageId: 'cancelled', text: 'Open foreground on A.' })
    try {
      await firstProjected.promise
      await chat.send({ sessionId: 'session-2', text: 'Finish foreground on B.' })
      await chat.cancelPendingSends('session-1')
      await sendA
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaryPrompts).toEqual([])
      releaseActualStream.resolve()
      await vi.waitFor(() => expect(summaryPrompts).toHaveLength(1))
      expect(summaryPrompts[0]).toContain('session-2')
      expect(summaryPrompts[0]).not.toContain('session-1')
    }
    finally {
      releaseActualStream.resolve()
      await sendA
      flags.setPreference(CONVERSATION_COMPACT_FLAG.key, undefined)
    }
  })

  it('frees a cancelled preparing send without waiting for its blocked session read', async () => {
    const flags = useFeatureFlagsStore()
    flags.setVariant(CONVERSATION_COMPACT_FLAG.key, 'background')
    flags.setPreference(CONVERSATION_COMPACT_FLAG.key, true)
    const readStarted = Promise.withResolvers<void>()
    const finishRead = Promise.withResolvers<boolean>()
    let foregrounds = 0
    let summaries = 0
    llmStreamMock.mockImplementation(async (model: string, provider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      if (options.taskTools) {
        summaries++
        await options.onStreamEvent?.({ type: 'text-delta', text: 'fixture note' })
        return
      }
      foregrounds++
      await options.prepareConversation!(nativeCompactFixture(), {
        model,
        request: provider.generation(model),
        scope: 'native-paused-read',
        measureContextBytes: value => new TextEncoder().encode(JSON.stringify(value)).byteLength,
      })
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const chat = useChatStore()
    await chat.send({ sessionId: 'session-1', text: 'Queue a background snapshot.' })
    loadSessionMock.mockImplementationOnce(() => {
      readStarted.resolve()
      return finishRead.promise
    })
    const second = chat.send({ sessionId: 'session-2', text: 'A send still preparing.' }).catch(error => error)
    try {
      await readStarted.promise
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(summaries).toBe(0)
      await chat.cancelPendingSends('session-2')
      // This assertion completes while the cancelled read is still held.
      await vi.waitFor(() => expect(summaries).toBe(1))
      finishRead.resolve(true)
      expect(await second).toMatchObject({ name: 'AbortError' })
      expect(foregrounds).toBe(1)
    }
    finally {
      finishRead.resolve(true)
      await second
      flags.setPreference(CONVERSATION_COMPACT_FLAG.key, undefined)
    }
  })

  it('samples direct ingest sticker eligibility before the caller can change it', async () => {
    const chat = useChatStore()
    const stickers = useStickersStore()
    const prompts: string[] = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
      prompts.push(JSON.stringify(context))
      await options.onStreamEvent?.({ type: 'finish' })
    })

    stickers.enabled = false
    stickers.frequency = 100
    try {
      const first = chat.ingest('Send while stickers are disabled.', { model: 'gpt-test', chatProvider: provider })
      stickers.enabled = true
      await first
      await chat.ingest('Send after enabling stickers.', { model: 'gpt-test', chatProvider: provider })
      expect(prompts).toHaveLength(2)
      expect(prompts[0]).not.toContain('<|STICKER')
      expect(prompts[1]).toContain('<|STICKER')
    }
    finally {
      stickers.resetState()
    }
  })

  it('stops a queued Host notice when its delivery signal is cancelled before storage', async () => {
    const held = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    llmStreamMock.mockImplementationOnce(async () => {
      started.resolve()
      await held.promise
    })
    const store = useChatStore()
    const first = store.send({ sessionId: 'session-1', text: 'Existing original turn.' })
    await started.promise
    const control = new AbortController()
    const queued = store.notifyConversation('session-1', { source: 'airi:terminal-settlement', text: 'Controlled execution result.', messageId: 'terminal:queued-action' }, { waitForCompletion: false, signal: control.signal })
    await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))
    control.abort(new Error('The original request was cancelled.'))
    held.resolve()
    await first
    expect(await queued).toBeUndefined()
    expect(llmStreamMock).toHaveBeenCalledOnce()
    expect(sessionMessages['session-1'].some(message => message.id === 'terminal:queued-action')).toBe(false)
  })

  it('acknowledges a stored Host notice without tying the new generation to delivery cleanup', async () => {
    const held = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let generationSignal: AbortSignal | undefined
    llmStreamMock.mockImplementationOnce(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      generationSignal = options.abortSignal
      started.resolve()
      await held.promise
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    const control = new AbortController()
    const receipt = await store.notifyConversation('session-1', { source: 'airi:terminal-settlement', text: 'Controlled execution result.', messageId: 'terminal:stored-action' }, { waitForCompletion: false, signal: control.signal })
    await started.promise
    control.abort(new Error('The Main delivery context has finished.'))
    expect(receipt).toEqual({ sessionId: 'session-1', messageId: 'terminal:stored-action' })
    expect(generationSignal?.aborted).toBe(false)
    held.resolve()
    await vi.waitFor(() => expect(store.activeTurns).toHaveLength(0))
    expect(sessionMessages['session-1'].find(message => message.id === receipt?.messageId)).toMatchObject({ notice: { source: 'airi:terminal-settlement' } })
    expect(llmStreamMock).toHaveBeenCalledOnce()
  })

  it('keeps the existing default of awaiting a notice generation before returning', async () => {
    const held = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    llmStreamMock.mockImplementationOnce(async () => {
      started.resolve()
      await held.promise
    })
    const store = useChatStore()
    let finished = false
    const delivery = store.notifyConversation('session-1', { source: 'background-task', text: 'Controlled task result.' }).then((receipt) => {
      finished = true
      return receipt
    })
    await started.promise
    expect(finished).toBe(false)
    held.resolve()
    expect(await delivery).toMatchObject({ sessionId: 'session-1' })
    expect(finished).toBe(true)
  })

  it('cancels a named submission while session preparation is pending', async () => {
    const loading = Promise.withResolvers<boolean>()
    loadSessionMock.mockReturnValueOnce(loading.promise)
    const store = useChatStore()
    const submission = store.submit({ sessionId: 'session-1', messageId: 'pending-input', text: 'Stop this request' })
    const rejected = expect(submission).rejects.toThrow('Chat turn cancelled')
    await store.cancelTurn({ sessionId: 'session-1', turnId: 'pending-input' })
    loading.resolve(true)
    await rejected
    expect(llmStreamMock).not.toHaveBeenCalled()
    expect(sessionMessages['session-1'].some(message => message.id === 'pending-input')).toBe(false)
  })

  it('waits for the transcript of a submitted voice message instead of transcribing the file', async () => {
    const requests: Conversation[] = []
    llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
      const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
      requests.push(await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'audio-model', measureContextBytes }))
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-1',
      text: '',
      attachments: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' }],
      audioTranscriptPending: true,
    })

    // The message is in the chat at once. The text-only model waits for its transcript.
    expect(sessionMessages['session-1'].some(message => message.id === 'voice-1')).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(llmStreamMock).not.toHaveBeenCalled()

    await store.settleAudioTranscript({ sessionId: 'session-1', messageId: 'voice-1', transcript: 'hello there' })

    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0].turns.findLast(turn => turn.type === 'user')).toMatchObject({
      content: expect.arrayContaining([{ type: 'text', text: 'hello there' }]),
    })
    expect(sessionMessages['session-1'].find(message => message.id === 'voice-1')?.audioTranscripts).toEqual(['hello there'])
  })

  describe('with Hearing enabled and a text-only model', () => {
    function seedEarlierVoiceMessage() {
      sessionMessages['session-1'] = [
        { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
        { role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }], createdAt: 2, id: 'old-voice' },
      ] as ChatHistoryItem[]
    }

    async function* emptyTranscription() {
      yield { type: 'update', segments: [{ text: '' }] }
      yield { type: 'complete' }
    }

    // https://github.com/moeru-ai/airi/issues/3552
    // ROOT CAUSE:
    //
    // Each send transcribes every earlier recording again. A silent clip returns no text.
    // `prepareTextOnlyAudioContext` threw for that result and stopped every later send.
    //
    // We fixed this by throwing only for the last user turn. An earlier recording becomes a placeholder.
    it('sends a typed message when an earlier recording transcribes to nothing (Issue #3552)', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      hearingMocks.enabled = true
      hearingMocks.transcribe.mockImplementation(emptyTranscription)
      seedEarlierVoiceMessage()
      const requests: Conversation[] = []
      llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
        const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
        requests.push(await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'text-model', measureContextBytes }))
        await options.onStreamEvent?.({ type: 'finish' })
      })

      await useChatStore().send({ sessionId: 'session-1', text: 'typed after a silent clip' })

      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0])).toContain('stage.chat.audio.transcription-unavailable')
      expect(JSON.stringify(requests[0])).toContain('typed after a silent clip')
      // A placeholder is request text. The stored message must stay without a transcript.
      expect(sessionMessages['session-1'].find(message => message.id === 'old-voice')?.audioTranscripts).toBeUndefined()
    })

    it('sends a typed message when an earlier recording fails to transcribe (Issue #3552)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      hearingMocks.enabled = true
      hearingMocks.transcribe.mockImplementation(async function* () {
        throw new Error('provider unreachable')
      })
      seedEarlierVoiceMessage()
      const requests: Conversation[] = []
      llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
        const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
        requests.push(await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'text-model', measureContextBytes }))
        await options.onStreamEvent?.({ type: 'finish' })
      })

      await useChatStore().send({ sessionId: 'session-1', text: 'typed after a failed clip' })

      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests[0])).toContain('stage.chat.audio.transcription-unavailable')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('An earlier recording could not be transcribed'), expect.any(Error))
    })

    it('sends a typed message when an earlier recording has no transcription provider (Issue #3552)', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      hearingMocks.enabled = true
      hearingMocks.configured = false
      seedEarlierVoiceMessage()
      const requests: Conversation[] = []
      llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
        const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
        requests.push(await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'text-model', measureContextBytes }))
        await options.onStreamEvent?.({ type: 'finish' })
      })

      await useChatStore().send({ sessionId: 'session-1', text: 'typed without a provider' })

      expect(JSON.stringify(requests[0])).toContain('stage.chat.audio.transcription-unavailable')
      expect(hearingMocks.transcribe).not.toHaveBeenCalled()
    })

    it('reports a missing transcription provider for the recording that is sent now (Issue #3552)', async () => {
      hearingMocks.enabled = true
      hearingMocks.configured = false
      sessionMessages['session-1'] = [{ role: 'system', content: 'system prompt', createdAt: 1, id: 'system' }]
      llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
        const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
        await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'text-model', measureContextBytes })
      })

      await expect(useChatStore().send({
        sessionId: 'session-1',
        text: '',
        attachments: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' }],
      })).rejects.toThrow('Configure a transcription provider')
    })

    it('does not request a failed earlier recording again on the next send (Issue #3552)', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      hearingMocks.enabled = true
      hearingMocks.transcribe.mockImplementation(emptyTranscription)
      seedEarlierVoiceMessage()
      llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
        const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
        await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'text-model', measureContextBytes })
        await options.onStreamEvent?.({ type: 'finish' })
      })

      await useChatStore().send({ sessionId: 'session-1', text: 'first' })
      await useChatStore().send({ sessionId: 'session-1', text: 'second' })

      expect(hearingMocks.transcribe).toHaveBeenCalledTimes(1)
    })

    it('still reports an empty transcription of the recording that is sent now (Issue #3552)', async () => {
      hearingMocks.enabled = true
      hearingMocks.transcribe.mockImplementation(emptyTranscription)
      sessionMessages['session-1'] = [{ role: 'system', content: 'system prompt', createdAt: 1, id: 'system' }]
      llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
        const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
        await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: 'text-model', measureContextBytes })
      })

      await expect(useChatStore().send({
        sessionId: 'session-1',
        text: '',
        attachments: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' }],
      })).rejects.toThrow('The recording has no completed transcription')
    })
  })

  it('removes a submitted voice message whose transcript has no speech', async () => {
    const store = useChatStore()
    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-silent',
      text: '',
      attachments: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' }],
      audioTranscriptPending: true,
    })

    await store.settleAudioTranscript({ sessionId: 'session-1', messageId: 'voice-silent', transcript: '' })

    // The turn ends without a reply or an error message.
    expect(sessionMessages['session-1']).toEqual([{ role: 'system', content: 'system prompt', createdAt: 1, id: 'system' }])
    expect(llmStreamMock).not.toHaveBeenCalled()
  })

  it('uses the target character settings for a text send to another session', async () => {
    cardSelections.set('bob', { provider: 'bob-provider', model: 'bob-model' })
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    await store.send({ sessionId: 'session-2', text: 'For Bob' })

    expect(getChatProviderInstanceMock).toHaveBeenCalledWith('bob-provider', { reasoning: 'disabled' })
    expect(getChatProviderInstanceMock).not.toHaveBeenCalledWith('mock-provider', expect.anything())
    expect(llmStreamMock.mock.calls[0]?.[0]).toBe('bob-model')
    expect(activeSessionIdRef.value).toBe('session-1')
  })

  it('keeps a queued typed turn on its session character after the active card changes', async () => {
    cardSelections.set('alice', { provider: 'alice-provider', model: 'alice-model' })
    const firstStream = Promise.withResolvers<void>()
    const steps: Array<{ model: string, providerId: string }> = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      if (llmStreamMock.mock.calls.length === 1)
        await firstStream.promise
      const step = await options.resolveStep!()
      steps.push({ model: step.model, providerId: step.providerId })
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    const first = store.send({ sessionId: 'session-1', text: 'First' })
    await vi.waitFor(() => expect(llmStreamMock).toHaveBeenCalledOnce())
    const queued = store.send({ sessionId: 'session-1', text: 'Queued' })
    await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

    // Selecting another card writes its selection into the active consciousness settings.
    activeProviderRef.value = 'selected-card-provider'
    activeModelRef.value = 'selected-card-model'
    try {
      firstStream.resolve()
      await Promise.all([first, queued])
    }
    finally {
      activeModelRef.value = 'gpt-test'
    }

    expect(llmStreamMock.mock.calls[1]?.[0]).toBe('alice-model')
    expect(steps).toEqual([
      { model: 'alice-model', providerId: 'alice-provider' },
      { model: 'alice-model', providerId: 'alice-provider' },
    ])
    expect(getChatProviderInstanceMock).not.toHaveBeenCalledWith('selected-card-provider', expect.anything())
  })

  it('reads the session character settings and prompt again before each model step', async () => {
    cardSelections.set('alice', { provider: 'alice-provider', model: 'alice-model' })
    cardPrompt.value = 'Alice prompt'
    const steps: Awaited<ReturnType<NonNullable<StreamOptions['resolveStep']>>>[] = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      steps.push(await options.resolveStep!())
      // A tool round edits the character before the next model request.
      cardSelections.set('alice', { provider: 'official-provider', model: 'chat-auto' })
      cardPrompt.value = 'Edited Alice prompt'
      steps.push(await options.resolveStep!())
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    await store.send({ sessionId: 'session-1', text: 'Use a tool' })

    // The session prompt also carries the format rules and the memory index, so only its parts are checked.
    expect(steps[0]).toMatchObject({ model: 'alice-model', providerId: 'alice-provider', systemPrompt: expect.stringContaining('Alice prompt') })
    expect(steps[0]?.systemPrompt).toMatch(/Plugin toolset guidance\.$/)
    expect(steps[0]?.headers).not.toHaveProperty(AIRI_CHAT_SESSION_ID_HEADER)
    expect(steps[1]).toMatchObject({ model: 'chat-auto', providerId: 'official-provider', systemPrompt: expect.stringContaining('Edited Alice prompt') })
    expect(steps[1]?.headers).toMatchObject({
      [AIRI_CHAT_SESSION_ID_HEADER]: 'session-1',
      [AIRI_CHAT_ROUND_ID_HEADER]: expect.any(String),
    })
    expect(getChatProviderInstanceMock).toHaveBeenLastCalledWith('official-provider', { reasoning: 'disabled' })
  })

  it('projects stored audio and recognizes provider-declared image input across model changes', async () => {
    cardSelections.set('alice', { provider: 'mock-provider', model: 'multimodal-model' })
    consciousnessModels.value = [
      { id: 'multimodal-model', inputModalities: ['text', 'audio', 'image'], contextLength: 64000, metadata: { maxOutput: 8000 } },
      { id: 'text-model', inputModalities: ['text'], contextLength: 16000, metadata: { abilities: { vision: false }, maxOutput: 2000 } },
    ]
    const requests: Conversation[] = []
    llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
      const imageStep = await options.resolveStep!()
      expect(imageStep).toMatchObject({ contextWindowTokens: 64000, modelMaxOutputTokens: 8000, supportsVisionInput: true })
      cardSelections.set('alice', { provider: 'mock-provider', model: 'text-model' })
      const textStep = await options.resolveStep!()
      expect(textStep).toMatchObject({ contextWindowTokens: 16000, modelMaxOutputTokens: 2000, supportsVisionInput: false })
      const measureContextBytes = (value: Conversation) => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength
      requests.push(await options.prepareConversation!(context, { model, providerId: options.providerId, request: chatProvider.generation(model), scope: model, measureContextBytes }))
      // Core passes a new conversation with the completed tool round after a scope change.
      const continued: Conversation = { turns: [...context.turns] }
      requests.push(await options.prepareConversation!(continued, { model: 'text-model', providerId: 'mock-provider', request: chatProvider.generation('text-model'), scope: 'text-model', measureContextBytes }))
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    await store.send({
      sessionId: 'session-1',
      text: '',
      attachments: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==', transcript: 'spoken words' }],
    })

    expect(requests[0]?.turns.findLast(turn => turn.type === 'user')?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'audio' }),
    ]))
    expect(requests[1]?.turns.findLast(turn => turn.type === 'user')?.content).toEqual(expect.arrayContaining([
      { type: 'text', text: 'spoken words' },
    ]))
    expect(requests[1]?.turns.findLast(turn => turn.type === 'user')?.content).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'audio' }),
    ]))
  })

  it('sends audio over Responses only to an endpoint that accepts it', async () => {
    cardSelections.set('alice', { provider: 'mock-provider', model: 'audio-model' })
    consciousnessModels.value = [{ id: 'audio-model', inputModalities: ['text', 'audio'], metadata: {} }]
    const requests: Conversation[] = []
    llmStreamMock.mockImplementation(async (model: string, chatProvider: GenerationProvider, context: Conversation, options: LlmStreamOptions) => {
      requests.push(await options.prepareConversation!(context, {
        model,
        providerId: options.providerId,
        request: chatProvider.generation(model),
        scope: model,
        measureContextBytes: value => new TextEncoder().encode(JSON.stringify(conversationToChatMessages(value))).byteLength,
      }))
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    for (const baseURL of ['https://openrouter.ai/api/v1', 'https://api.openai.com/v1']) {
      getChatProviderInstanceMock.mockResolvedValueOnce({
        generation: (model: string) => createOpenAICompatibleProvider({ baseURL, protocol: 'responses' }).generation(model),
      } satisfies GenerationProvider)
      await store.send({
        sessionId: 'session-1',
        text: '',
        attachments: [{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==', transcript: 'spoken words' }],
      })
    }

    expect(requests).toHaveLength(2)
    expect(requests[0]?.turns.findLast(turn => turn.type === 'user')?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'audio' }),
    ]))
    expect(requests[1]?.turns.findLast(turn => turn.type === 'user')?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', text: expect.stringContaining('spoken words') }),
    ]))
    expect(requests[1]?.turns.findLast(turn => turn.type === 'user')?.content).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'audio' }),
    ]))
  })

  it('uses the target character settings for a voice submission', async () => {
    cardSelections.set('bob', { provider: 'bob-provider', model: 'bob-model' })
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    await store.submit({ sessionId: 'session-2', messageId: 'bob-voice', text: 'For Bob' })
    // The submission resolves with the stored message, before the model request starts.
    await vi.waitFor(() => expect(llmStreamMock).toHaveBeenCalled())

    expect(getChatProviderInstanceMock).toHaveBeenCalledWith('bob-provider', { reasoning: 'disabled' })
    expect(llmStreamMock.mock.calls[0]?.[0]).toBe('bob-model')
    expect(activeSessionIdRef.value).toBe('session-1')
  })

  it('resolves the provider and rebuilds prior tools inside the serializable send action', async () => {
    const resolvedToolNames: string[][] = []
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      const tools = typeof options.tools === 'function' ? await options.tools() : options.tools
      resolvedToolNames.push(tools.map((tool: Tool) => tool.name))
      await options.onStreamEvent({ type: 'text-delta', text: 'ok' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()
    const result = await store.send({
      sessionId: 'session-1',
      text: 'show a widget',
      tools: [{ name: 'stage_widgets' }],
    })
    await store.send({
      sessionId: 'session-1',
      text: 'continue',
    })

    expect(getChatProviderInstanceMock).toHaveBeenCalledTimes(2)
    expect(getChatProviderInstanceMock).toHaveBeenCalledWith('mock-provider', { reasoning: 'disabled' })
    expect(() => structuredClone(result)).not.toThrow()
    // The wake word tool and the recipe tool join every turn, and neither is a stored tool. Reply cards are on by default,
    // so the owner's chat also gets the card tool and the icon search. The owner answers questions, so it also gets the
    // tool that asks them.
    expect(resolvedToolNames).toEqual([
      ['stage_widgets', 'configure_wake_words', 'builtIn_useRecipe', 'builtIn_readMemory', 'builtIn_writeMemory', 'builtIn_forgetMemory', 'builtIn_shareMemory', 'builtIn_changeGeneralMemory', 'builtIn_proposeRecipe', 'builtIn_readRecipe', 'builtIn_drawCard', 'builtIn_searchIcons', 'builtIn_askQuestions'],
      ['stage_widgets', 'configure_wake_words', 'builtIn_useRecipe', 'builtIn_readMemory', 'builtIn_writeMemory', 'builtIn_forgetMemory', 'builtIn_shareMemory', 'builtIn_changeGeneralMemory', 'builtIn_proposeRecipe', 'builtIn_readRecipe', 'builtIn_drawCard', 'builtIn_searchIcons', 'builtIn_askQuestions'],
    ])
  })

  // A code word gives the steps of its recipe to the owner's message. They stay with it for later turns.
  it('stores the steps of a recipe that a code word starts with the owner message', async () => {
    const prompts: string[] = []
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, context: Conversation, options: StreamOptions) => {
      prompts.push(JSON.stringify(context))
      await options.onStreamEvent?.({ type: 'finish' })
    })
    await useRecipesStore().add({
      name: 'i-have-adhd',
      description: 'ADHD-friendly answers.',
      instructions: 'Start with the next step.',
      keywords: ['/i-have-adhd'],
      enabled: true,
    })
    const store = useChatStore()

    await store.send({ sessionId: 'session-1', text: '/i-have-adhd help me plan' })
    await store.send({ sessionId: 'session-1', text: 'what next?' })

    expect(createSessionMock).not.toHaveBeenCalled()
    expect(sessionMessages['session-1']?.find(message => message.role === 'user')).toMatchObject({ content: '/i-have-adhd help me plan', invoked: [{ name: 'i-have-adhd', instructions: 'Start with the next step.' }] })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Start with the next step.')
  })

  // A scene belongs to a persona. Its run reads general memories and its persona's own, and cannot save recipes.
  it('gives a scene run its card memories, the general ones, and no recipe proposals', async () => {
    sessionMetas['scene-session'] = { sessionId: 'scene-session', userId: 'local', characterId: 'discord-host', bindings: ['discord:channel:a'], createdAt: 1, updatedAt: 1 }
    const toolNames: string[][] = []
    let prompt = ''
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, context: Conversation, options: any) => {
      prompt = JSON.stringify(context)
      const tools = typeof options.tools === 'function' ? await options.tools() : options.tools
      toolNames.push(tools.map((tool: Tool) => tool.name))
      await options.onStreamEvent({ type: 'finish' })
    })
    const memory = useMemoryStore()
    const nickname = (await memory.write({ description: 'What the owner likes to be called.', body: 'Yumeka.' }, 'default'))!
    await memory.makeGeneral(nickname)
    const rules = (await memory.write({ description: 'Rules of this channel.', body: 'No spoilers.' }, 'discord-host'))!
    await memory.write({ description: 'How the focus card answers.', body: 'Next step first.' }, 'focus')

    await useChatStore().send({ sessionId: 'scene-session', text: 'save a recipe for me' })

    expect(toolNames[0]).not.toContain('builtIn_proposeRecipe')
    expect(toolNames[0]).toContain('builtIn_writeMemory')
    expect(prompt).toContain(`- ${rules.id}: Rules of this channel.`)
    expect(prompt).toContain(`- ${nickname.id}: What the owner likes to be called.`)
    expect(prompt).not.toContain('How the focus card answers.')

    // With long-term memory off, no memory tool or index reaches the run.
    memory.enabled = false
    await useChatStore().send({ sessionId: 'scene-session', text: 'hello again' })

    expect(toolNames[1]).not.toContain('builtIn_writeMemory')
    expect(prompt).not.toContain('Rules of this channel.')
  })

  // https://github.com/moeru-ai/airi/pull/3803
  // ROOT CAUSE:
  // Retry edited history before the send queue could serialize it. Check local requests before cutting history.
  it.each(['preparing', 'generating'] as const)('keeps the failed turn while another request is %s', async (phase) => {
    const sessionId = 'session-1'
    sessionMessages[sessionId].push(
      { role: 'user', content: 'Summarize the note.', id: 'failed-user' },
      { role: 'error', content: 'The connection closed.', id: 'failed-error' },
    )
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    if (phase === 'preparing') {
      loadSessionMock.mockImplementationOnce(async () => {
        entered.resolve()
        await released.promise
        return true
      })
    }
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      if (phase === 'generating') {
        entered.resolve()
        await released.promise
      }
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    const active = store.send({ sessionId, text: 'Read a different note.' })
    let queued: typeof active | undefined
    try {
      await entered.promise
      if (phase === 'generating') {
        queued = store.send({ sessionId, text: 'Read the next note.' })
        await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))
      }
      const history = sessionMessages[sessionId]
      await expect(store.retry({ sessionId, index: 2 })).rejects.toThrow('stage.chat.actions.retry-busy')
      expect(sessionMessages[sessionId]).toBe(history)
      expect(history[2]?.id).toBe('failed-error')
    }
    finally {
      released.resolve()
      await Promise.all([active, queued])
    }
  })

  // https://github.com/moeru-ai/airi/pull/3803
  // ROOT CAUSE:
  // Retry wrote a prefix, then waited for storage. Other requests could read it before Retry restored the old turn.
  it('holds same-chat sends until a failed retry restores its history', async () => {
    const sessionId = 'session-1'
    sessionMessages[sessionId].push(
      { role: 'user', content: 'Summarize the note.', id: 'failed-user' },
      { role: 'error', content: 'The connection closed.', id: 'failed-error' },
    )
    const cut = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    persistSessionMessagesMock.mockImplementationOnce(async () => {
      cut.resolve()
      await released.promise
      throw new Error('Could not store the new history.')
    })
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    const retry = expect(store.retry({ sessionId, index: 2 })).rejects.toThrow('Could not store the new history.')
    let waiting: ReturnType<typeof store.send> | undefined
    try {
      await cut.promise
      await expect(store.retry({ sessionId, index: 2 })).rejects.toThrow('stage.chat.actions.retry-busy')
      const cancelled = expect(store.send({ sessionId, messageId: 'cancelled', text: 'Open a different note.' })).rejects.toMatchObject({ name: 'AbortError' })
      await store.cancelTurn({ sessionId, turnId: 'cancelled' })
      await cancelled
      waiting = store.send({ sessionId, text: 'Read a different note.' })
      await store.send({ sessionId: 'session-2', text: 'Look at this note instead.' })
      expect(llmStreamMock).toHaveBeenCalledOnce()
      expect(sessionMessages[sessionId].map(message => message.id)).toEqual(['system'])
    }
    finally {
      released.resolve()
      await retry
      await waiting
    }

    expect(sessionMessages[sessionId].some(message => message.id === 'failed-error')).toBe(true)
    expect(sessionMessages[sessionId].some(message => message.id === 'cancelled')).toBe(false)
    expect((await waiting)?.messages).toMatchObject([{ role: 'user', content: 'Read a different note.' }])
    expect(llmStreamMock).toHaveBeenCalledTimes(2)
  })

  // https://github.com/moeru-ai/airi/pull/3803
  // ROOT CAUSE:
  // Retry did not own a cancellable send until after storage. The cut now also listens for session cancellation.
  it('restores the old turn when a retry is cancelled before submission', async () => {
    const sessionId = 'session-1'
    sessionMessages[sessionId].push(
      { role: 'user', content: 'Summarize the note.', id: 'failed-user' },
      { role: 'error', content: 'The connection closed.', id: 'failed-error' },
    )
    const cut = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    persistSessionMessagesMock.mockImplementationOnce(async () => {
      cut.resolve()
      await released.promise
    })

    const store = useChatStore()
    const retry = expect(store.retry({ sessionId, index: 2 })).rejects.toMatchObject({ name: 'AbortError' })
    try {
      await cut.promise
      await store.cancelPendingSends(sessionId)
    }
    finally {
      released.resolve()
      await retry
    }
    expect(sessionMessages[sessionId].map(message => message.id)).toEqual(['system', 'failed-user', 'failed-error'])
    expect(llmStreamMock).not.toHaveBeenCalled()
  })

  it('preserves image attachments when retrying a failed turn', async () => {
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
        ],
        id: 'user-image',
      },
      { role: 'error', content: 'Provider failed' },
    ]

    const store = useChatStore()
    await store.retry({ sessionId: 'session-1', index: 2 })

    // The retried turn stores the image as an asset reference. The provider still receives its bytes.
    const retried = sessionMessages['session-1'].findLast(message => message.role === 'user')
    expect(retried?.content).toEqual([
      { type: 'text', text: 'What is this?' },
      { type: 'image_url', image_url: { url: expect.stringMatching(/^airi-asset:[0-9a-f]{64}$/) } },
    ])
    const context = llmStreamMock.mock.calls.at(-1)![2] as Conversation
    expect(context.turns.findLast(turn => turn.type === 'user')).toMatchObject({
      content: expect.arrayContaining([expect.objectContaining({ type: 'image', url: 'data:image/png;base64,aW1hZ2U=' })]),
    })
  })

  // ROOT CAUSE:
  //
  // A retry that failed before storage lost its source turn and recording.
  // Retry cut the history, then only appended an error:
  //
  // setSessionMessages(sessionId, currentMessages.slice(0, sourceIndex))
  //
  // We fixed this by restoring the history when the storage receipt rejects.
  it('keeps the source turn when a retry fails before its new turn is stored', async () => {
    const recording: ChatHistoryItem = {
      role: 'user',
      content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }],
      id: 'user-recording',
    }
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      recording,
      { role: 'error', content: 'Provider failed' },
    ]
    getChatProviderInstanceMock.mockResolvedValueOnce(undefined)

    const store = useChatStore()
    await expect(store.retry({ sessionId: 'session-1', index: 2 })).rejects.toThrow('Failed to resolve chat provider')

    expect(sessionMessages['session-1']).toMatchObject([
      { role: 'system', id: 'system' },
      recording,
      { role: 'error', content: 'Provider failed' },
      { role: 'error', content: 'Failed to resolve chat provider "mock-provider"' },
    ])
    expect(llmStreamMock).not.toHaveBeenCalled()
  })

  it('cancels vision preprocessing when its chat turn is cancelled', async () => {
    visionMocks.configured = true
    let visionSignal: AbortSignal | undefined
    visionMocks.runInference.mockImplementation(({ abortSignal }: { abortSignal?: AbortSignal }) => new Promise<string>((_resolve, reject) => {
      visionSignal = abortSignal
      abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
    }))

    const store = useChatStore()
    const sending = store.send({
      sessionId: 'session-1',
      text: 'Read this',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })
    await vi.waitFor(() => expect(visionSignal).toBeDefined())

    await store.cancelPendingSends('session-1')

    await sending
    expect(visionSignal?.aborted).toBe(true)
    expect(llmStreamMock).not.toHaveBeenCalled()
  })

  it('routes cancellation from a follower window to the leader runtime', async () => {
    // ROOT CAUSE:
    //
    // The Electron chat window owns a follower-only Pinia runtime. Calling an
    // unsynchronized cancellation action there only reached its idle local
    // chat runtime, so the leader window kept generating the LLM response.
    //
    // Cancellation is now a synchronized action. The follower RPC reaches the
    // leader-owned AbortController and waits for the active send to settle.
    const namespace = `chat-cancellation:${crypto.randomUUID()}`
    const leaderPinia = createPinia()
    const leaderRuntime = createSyncedPiniaPlugin({
      callTimeout: 1000,
      leadership: 'leader-only',
      namespace,
    })
    leaderPinia.use(leaderRuntime.plugin)
    createApp({}).use(leaderPinia)

    const followerPinia = createPinia()
    const followerRuntime = createSyncedPiniaPlugin({
      callTimeout: 1000,
      leadership: 'follower-only',
      namespace,
    })
    followerPinia.use(followerRuntime.plugin)
    createApp({}).use(followerPinia)

    try {
      await vi.waitFor(() => expect(leaderRuntime.isLeader()).toBe(true))

      setActivePinia(leaderPinia)
      const leaderStore = useChatStore()

      setActivePinia(followerPinia)
      const followerStore = useChatStore()
      await vi.waitFor(() => expect(followerRuntime.getLeaderId()).toBe(leaderRuntime.participantId))

      let leaderSignal: AbortSignal | undefined
      llmStreamMock.mockImplementationOnce(async (_model, _provider, _messages, options: StreamOptions) => {
        leaderSignal = options.abortSignal
        await new Promise<void>((resolve) => {
          if (options.abortSignal?.aborted) {
            resolve()
            return
          }
          options.abortSignal?.addEventListener('abort', () => resolve(), { once: true })
        })
      })

      setActivePinia(followerPinia)
      const sending = followerStore.send({
        sessionId: 'session-1',
        text: 'keep generating',
      })
      await vi.waitFor(() => expect(leaderSignal).toBeDefined())

      await followerStore.cancelPendingSends('session-1')
      await sending

      expect(leaderSignal?.aborted).toBe(true)
      expect(leaderStore.activeTurns).toEqual([])
    }
    finally {
      followerRuntime.dispose()
      leaderRuntime.dispose()
      disposePinia(followerPinia)
      disposePinia(leaderPinia)
    }
  })

  it('starts chat-model telemetry and captures the provider prompt after vision preprocessing', async () => {
    visionMocks.configured = true
    let resolveVision!: (description: string) => void
    visionMocks.runInference.mockReturnValue(new Promise<string>((resolve) => {
      resolveVision = resolve
    }))
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    const sending = store.send({
      sessionId: 'session-1',
      text: 'Read this',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })
    await vi.waitFor(() => expect(visionMocks.runInference).toHaveBeenCalledOnce())

    expect(spanBegins(AgentNames.ModelRequest)).toHaveLength(0)
    expect(llmStreamMock).not.toHaveBeenCalled()

    resolveVision('A red square.')
    await sending

    expect(spanBegins(AgentNames.ModelRequest)).toHaveLength(1)
    expect(useContextObservabilityStore().lastPromptProjection?.composedMessage).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: 'user',
        content: expect.stringContaining('A red square.'),
      }),
    ]))
  })

  it('records the latest request usage separately from the generation total', async () => {
    const image = `data:image/png;base64,${'A'.repeat(80)}`
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      const project = () => options.prepareConversation?.({
        turns: [{ type: 'user', id: 'user-1', content: [{ type: 'text', text: 'Look' }] }],
      }, {
        model: 'gpt-test',
        scope: 'test-scope',
        request: { protocol: 'chat-completions', model: chat({ apiKey: 'test', baseURL: 'https://example.test/v1/', model: 'gpt-test' }), config: { model: 'gpt-test', apiKey: 'test', baseURL: 'https://example.test/v1/' } },
        measureContextBytes: () => 1,
        readProjectedRequest: () => ({
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'Look' },
              { type: 'image_url', image_url: { url: image } },
            ],
          }],
          tools: [{ type: 'function', function: { name: 'observe', parameters: { type: 'object' } } }],
        }),
      })
      await project()
      await project()
      await options.onGeneratedTurn?.({
        type: 'assistant',
        id: 'fixture-turn',
        status: 'completed',
        rounds: [80, 12].map((inputTokens, index) => ({
          id: `fixture/${index}`,
          modelCall: { model: 'gpt-test', finishReason: 'stop', usage: { inputTokens, outputTokens: 3, totalTokens: inputTokens + 3 } },
          content: [],
          toolInvocations: [],
          projectionIssues: [],
        })),
      })
      await options.onUsage?.({ inputTokens: 92, outputTokens: 6, totalTokens: 98, source: 'reported' })
      await options.onStreamEvent?.({ type: 'finish' })
    })

    await useChatStore().send({ sessionId: 'session-1', text: 'Look' })

    const projection = useContextObservabilityStore().lastPromptProjection
    expect(projection?.request?.model).toBe('gpt-test')
    expect(projection?.request?.contextWindowTokens).toBeUndefined()
    expect(projection?.breakdown?.imageBytes).toBeGreaterThan(0)
    expect(projection?.breakdown?.sections.some(section => section.kind === 'tool-schema' && section.title === 'observe')).toBe(true)
    expect(JSON.stringify(projection?.breakdown)).not.toContain('AAAA')
    expect(projection?.reportedUsage).toMatchObject({ source: 'reported', inputTokens: 12, outputTokens: 3, totalTokens: 15 })
  })

  // https://github.com/moeru-ai/airi/pull/3580
  // The fixed image allowance can exceed the model window for low-detail images.
  it('sends low-detail images when only the local estimate exceeds the context window', async () => {
    const model = 'gpt-4o'
    const contextWindowTokens = 128_000
    const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIAAQAAAADcA+lXAAAANklEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8G4IAAAFjdVCkAAAAAElFTkSuQmCC'
    const images = Array.from({ length: 81 }, () => ({
      type: 'image_url' as const,
      image_url: { url: imageUrl, detail: 'low' as const },
    }))
    sessionMessages['session-1'] = [
      { role: 'system', content: 'System prompt', createdAt: 1, id: 'system' },
      { role: 'user', content: images, createdAt: 2, id: 'images' },
    ]
    consciousnessModels.value = [{ id: model, contextLength: contextWindowTokens, metadata: { abilities: { vision: true } } }]
    const requestBodies: string[] = []
    const fetch = vi.fn(async (request: Request) => {
      requestBodies.push(await request.clone().text())
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    getChatProviderInstanceMock.mockResolvedValue(createOpenAICompatibleProvider({ baseURL: 'https://example.com/v1/', fetch }))
    llmStreamMock.mockImplementation((model: string, chatProvider: GenerationProvider, conversation: Conversation, options: StreamOptions) =>
      streamFrom({ model, chatProvider, conversation, options }),
    )

    const previousModel = activeModelRef.value
    activeModelRef.value = model
    try {
      await useChatStore().send({ sessionId: 'session-1', text: 'Review these images.' })
    }
    finally {
      activeModelRef.value = previousModel
    }

    expect(fetch).toHaveBeenCalledOnce()
    const request: { model: string, messages: Message[] } = JSON.parse(requestBodies[0]!)
    expect(request.model).toBe(model)
    const sentImages = request.messages.flatMap(message => message.role === 'user' && Array.isArray(message.content)
      ? message.content.filter(part => part.type === 'image_url')
      : [])
    expect(sentImages).toEqual(images)
    const measured = useContextObservabilityStore().lastPromptProjection?.measuredUsage
    expect(measured).toMatchObject({ model, contextWindowTokens, source: 'estimated' })
    expect(measured?.inputTokens).toBeGreaterThan(contextWindowTokens)
  })

  it('traces each tool call of a model request as a span on the tools track', async () => {
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'tool-call-start', toolCallId: 'call-1', toolName: 'home_assistant_list_entities' })
      await options.onStreamEvent?.({ type: 'tool-call', toolCallId: 'call-1', toolCallType: 'function', toolName: 'home_assistant_list_entities', args: '{"domain":"light"}' })
      await options.onStreamEvent?.({ type: 'tool-error', toolCallId: 'call-1', result: 'Could not reach Home Assistant: fetch failed', isError: true })
      await options.onStreamEvent?.({ type: 'tool-call', toolCallId: 'call-2', toolCallType: 'function', toolName: 'web_search', args: '{}' })
      await options.onStreamEvent?.({ type: 'tool-result', toolCallId: 'call-2', result: 'ok' })
      await options.onStreamEvent?.({ type: 'tool-call', toolCallId: 'call-3', toolCallType: 'function', toolName: 'web_search', args: '{}' })
      await options.onStreamEvent?.({ type: 'finish' })
    })

    await useChatStore().send({ sessionId: 'session-1', text: 'Turn on the lights' })

    const [llm] = spanBegins(AgentNames.ModelRequest)
    const [failed] = spanBegins('home_assistant_list_entities')
    const [succeeded, unanswered] = spanBegins('web_search')
    expect(failed).toMatchObject({
      track: 'agents/agent/tools',
      parentSpanId: llm.spanId,
      ids: { [AgentIdKeys.ToolCall]: 'call-1' },
      attrs: { [ATTR_GEN_AI_OPERATION_NAME]: AgentNames.ToolCall, [ATTR_GEN_AI_TOOL_NAME]: 'home_assistant_list_entities' },
    })
    expect(spanEnds(failed.spanId)).toEqual([expect.objectContaining({ status: 'error', message: 'Could not reach Home Assistant: fetch failed' })])
    expect(spanEnds(succeeded.spanId)).toEqual([expect.objectContaining({ status: 'ok' })])
    expect(spanEnds(unanswered.spanId)).toEqual([expect.objectContaining({ status: 'cancelled' })])
    // The first tool call is the first output of the model, so it ends the time to first token.
    expect(spanEnds(llm.spanId)[0]?.attrs?.[AgentAttributes.LLMTtftMs]).toEqual(expect.any(Number))
  })

  it('reuses a persisted image description on later turns', async () => {
    // ROOT CAUSE:
    //
    // The provider projection replaced images for one request. History kept
    // only the image, so later turns ran vision again for the same attachment.
    //
    // We fixed this by storing the description with its user message. Later
    // provider projections reuse the stored value.
    visionMocks.configured = true
    visionMocks.runInference.mockResolvedValue('A red square.')
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    const result = await store.send({
      sessionId: 'session-1',
      text: 'Read this',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })
    await store.send({
      sessionId: 'session-1',
      text: 'What color was it?',
    })

    // Storing the description spread the reactive message. Its content array
    // stayed a proxy, and `structuredClone` rejected the send result.
    expect(() => structuredClone(result)).not.toThrow()
    expect(visionMocks.runInference).toHaveBeenCalledOnce()
    // The read uses the vision selection of the session character, not the selection of the vision store.
    expect(visionMocks.runInference).toHaveBeenCalledWith(expect.objectContaining({ selection: { provider: 'vision-provider', model: visionMocks.model } }))
    expect(sessionMessages['session-1'].find(message => message.role === 'user' && Array.isArray(message.content))?.imageDescriptions).toEqual([
      {
        description: 'A red square.',
        imageIndex: 0,
      },
    ])
  })

  it('reports a failed read of the current image and stores no description', async () => {
    // ROOT CAUSE:
    //
    // An earlier fix stored each failed read as the image description. A
    // temporary failure then hid the image for good, and the send reported no error.
    visionMocks.configured = true
    visionMocks.runInference.mockRejectedValue(new Error('Vision inference timed out after 60000ms'))

    const store = useChatStore()
    await expect(store.send({
      sessionId: 'session-1',
      text: 'Read this',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })).rejects.toThrow('Vision inference timed out after 60000ms')

    expect(sessionMessages['session-1'].find(message => message.role === 'user')?.imageDescriptions).toBeUndefined()
  })

  it('reads a failed earlier image once for each vision selection', async () => {
    // ROOT CAUSE:
    //
    // Nothing kept a failed read, so each later turn read the same earlier
    // image again and failed, even a text message.
    visionMocks.configured = true
    visionMocks.runInference.mockRejectedValue(new Error('Vision inference timed out after 60000ms'))
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    await expect(store.send({
      sessionId: 'session-1',
      text: 'Read this',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })).rejects.toThrow()
    await store.send({ sessionId: 'session-1', text: 'Hello again' })

    expect(visionMocks.runInference).toHaveBeenCalledOnce()
    expect(useContextObservabilityStore().lastPromptProjection?.composedMessage).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: expect.stringContaining('The vision model failed to read it.') }),
    ]))

    visionMocks.model = 'another-model'
    visionMocks.runInference.mockResolvedValue('A red square.')
    await store.send({ sessionId: 'session-1', text: 'Try again' })

    expect(visionMocks.runInference).toHaveBeenCalledTimes(2)
    expect(sessionMessages['session-1'].find(message => message.role === 'user' && Array.isArray(message.content))?.imageDescriptions)
      .toEqual([{ description: 'A red square.', imageIndex: 0 }])
  })

  it('forgets the failed reads of a deleted session', async () => {
    visionMocks.configured = true
    visionMocks.runInference.mockRejectedValue(new Error('Vision inference timed out after 60000ms'))
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const imageMessage: ChatHistoryItem = { role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }], createdAt: 2 }
    const store = useChatStore()
    sessionMessages['session-1'] = [{ role: 'system', content: 'system prompt', createdAt: 1, id: 'system' }, { ...imageMessage }]
    await store.send({ sessionId: 'session-1', text: 'Hello' })

    await store.deleteSession('session-1')
    sessionMessages['session-1'] = [{ role: 'system', content: 'system prompt', createdAt: 1, id: 'system' }, { ...imageMessage }]
    await store.send({ sessionId: 'session-1', text: 'Hello' })

    expect(visionMocks.runInference).toHaveBeenCalledTimes(2)
  })

  it('keeps a failed earlier read inside its session', async () => {
    // ROOT CAUSE:
    //
    // A stored message without an id gets its turn id from its position. The
    // failed read of one session then skipped the image at that position in
    // another session.
    visionMocks.configured = true
    visionMocks.runInference.mockRejectedValue(new Error('Vision inference timed out after 60000ms'))
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    for (const sessionId of ['session-1', 'session-2']) {
      sessionMessages[sessionId] = [
        { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
        { role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }], createdAt: 2 },
      ]
    }

    const store = useChatStore()
    await store.send({ sessionId: 'session-1', text: 'Hello' })
    await store.send({ sessionId: 'session-2', text: 'Hello' })

    expect(visionMocks.runInference).toHaveBeenCalledTimes(2)
  })

  it('reads tool images with the vision model only for a chat model that cannot see them', async () => {
    visionMocks.configured = true
    visionMocks.runInference.mockResolvedValue('A settings window.')
    const toolImageReaders: Array<LlmStreamOptions['describeToolImage']> = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      toolImageReaders.push(options.describeToolImage)
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    await store.send({ sessionId: 'session-1', text: 'Look at my screen' })

    expect(await toolImageReaders[0]?.('data:image/png;base64,aW1hZ2U=')).toBe('A settings window.')
    expect(visionMocks.runInference).toHaveBeenCalledWith(expect.objectContaining({ workloadId: 'tool:image', selection: { provider: 'vision-provider', model: visionMocks.model } }))
  })

  it('stores the description of an image that a rerun tool returns', async () => {
    // ROOT CAUSE:
    //
    // The rerun entry points resolved tools without the image reader. A rerun
    // stored the original screenshot, and the next turn sent it again.
    visionMocks.configured = true
    visionMocks.runInference.mockResolvedValue('A settings window.')
    getToolsByNamesMock.mockImplementation(() => [{
      name: 'computer_use_read_image',
      inputSchema: { schema: { type: 'object', properties: {} } },
      execute: async () => [{ type: 'image', data: 'data:image/png;base64,aW1hZ2U=' }],
    }])
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      {
        role: 'assistant',
        id: 'assistant-1',
        content: '',
        createdAt: 2,
        slices: [{ type: 'tool-call', toolCall: { toolCallId: 'call-1', toolCallType: 'function', toolName: 'computer_use_read_image', args: '{}' } }],
        tool_results: [],
      },
    ]

    await useChatStore().rerunToolCall({
      sessionId: 'session-1',
      messageId: 'assistant-1',
      toolCallId: 'call-1',
      toolName: 'computer_use_read_image',
      args: '{}',
      tools: [{ name: 'computer_use_read_image' }],
    })

    const stored = JSON.stringify(sessionMessages['session-1'][1])
    expect(stored).not.toContain('data:image')
    expect(stored).toContain('A settings window.')
  })

  it('announces a rerun under its own turn label so a Host can admit its tools', async () => {
    // ROOT CAUSE:
    //
    // A rerun never reached `onBeforeSend`, so a Host-side listener never opened
    // an admission for it. Every controlled tool of that rerun failed for a
    // missing request id, and its attribution reused an earlier turn's label.
    let attribution: { sessionId?: string, turnId?: string } | undefined
    getToolsByNamesMock.mockImplementation(() => [{
      name: 'computer_use',
      inputSchema: { schema: { type: 'object', properties: {} } },
      execute: async (_input: unknown, options: ToolExecuteOptions & { attribution?: McpExecutionOptions['attribution'] }) => {
        attribution = options.attribution
        return 'done'
      },
    }])
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      {
        role: 'assistant',
        id: 'assistant-1',
        content: '',
        createdAt: 2,
        slices: [{ type: 'tool-call', toolCall: { toolCallId: 'call-1', toolCallType: 'function', toolName: 'computer_use', args: '{}' } }],
        tool_results: [],
      },
    ]

    const store = useChatStore()
    const started: string[] = []
    const ended: string[] = []
    store.onToolCallRerun(async ({ turnId }) => {
      started.push(turnId)
    })
    store.onToolCallRerunEnd(async ({ turnId }) => {
      ended.push(turnId)
    })

    await store.rerunToolCall({
      sessionId: 'session-1',
      messageId: 'assistant-1',
      toolCallId: 'call-1',
      toolName: 'computer_use',
      args: '{}',
      tools: [{ name: 'computer_use' }],
    })

    expect(started).toHaveLength(1)
    expect(ended).toEqual(started)
    expect(started[0]).toMatch(/^assistant-1:rerun:/)
    expect(attribution).toMatchObject({ sessionId: 'session-1', turnId: started[0] })
  })

  it('sends a note in place of a stored tool image while the vision model reads tool images', async () => {
    visionMocks.configured = true
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      { role: 'user', content: 'Look at my screen', createdAt: 2, id: 'user-1' },
      storedToolImageMessage(),
    ]

    await useChatStore().send({ sessionId: 'session-1', text: 'What did you see?' })

    const prompt = JSON.stringify(useContextObservabilityStore().lastPromptProjection?.composedMessage)
    expect(prompt).not.toContain('data:image')
    expect(prompt).toContain('A tool image was left out of the history.')
  })

  it('replays a stored tool image when no vision model reads tool images', async () => {
    // ROOT CAUSE:
    //
    // The note replaced stored tool images for each model without a declared
    // vision ability. Most catalogs omit it, so a model that sees images lost
    // its earlier screenshots and was told that it cannot see images.
    consciousnessModels.value = [{ id: 'gpt-test', metadata: {} }]
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      { role: 'user', content: 'Look at my screen', createdAt: 2, id: 'user-1' },
      storedToolImageMessage(),
    ]

    await useChatStore().send({ sessionId: 'session-1', text: 'What did you see?' })

    expect(JSON.stringify(useContextObservabilityStore().lastPromptProjection?.composedMessage)).not.toContain('left out')
  })

  it('leaves tool images alone when the tool image setting is off', async () => {
    visionMocks.configured = true
    visionMocks.useForToolImages = false
    const toolImageReaders: Array<LlmStreamOptions['describeToolImage']> = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      toolImageReaders.push(options.describeToolImage)
      await options.onStreamEvent?.({ type: 'finish' })
    })

    await useChatStore().send({ sessionId: 'session-1', text: 'Look at my screen' })

    expect(toolImageReaders).toEqual([undefined])
  })

  it('leaves tool images to a chat model that supports vision', async () => {
    visionMocks.configured = true
    consciousnessModels.value = [{ id: 'gpt-test', metadata: { abilities: { vision: true } } }]
    const toolImageReaders: Array<LlmStreamOptions['describeToolImage']> = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      toolImageReaders.push(options.describeToolImage)
      await options.onStreamEvent?.({ type: 'finish' })
    })

    await useChatStore().send({ sessionId: 'session-1', text: 'Look at my screen' })

    expect(toolImageReaders).toEqual([undefined])
  })

  it('sends images directly when the selected chat model supports vision', async () => {
    visionMocks.configured = true
    consciousnessModels.value = [{ id: 'gpt-test', metadata: { abilities: { vision: true } } }]
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, context: Conversation, options: StreamOptions) => {
      expect(context.turns.some(turn => turn.type === 'user' && turn.content.some(part => part.type === 'image'))).toBe(true)
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    await store.send({
      sessionId: 'session-1',
      text: 'Read this directly',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })

    expect(visionMocks.runInference).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/pull/2565#discussion_r4028809145
  it('does not restore request-only tools from session history', async () => {
    llmStreamMock.mockImplementation(async (_model: unknown, _provider: unknown, _messages: unknown, options: StreamOptions) => {
      if (typeof options.tools === 'function')
        await options.tools()
      await options.onStreamEvent?.({ type: 'finish' })
    })
    // ROOT CAUSE:
    // History retained tool selections and granted them to every later request.
    // Request-only tools must be selected again, even when history mentions them.
    const store = useChatStore()
    await store.send({ sessionId: 'session-1', text: 'Inspect', tools: [{ name: 'computer_use' }] })
    getToolsByNamesMock.mockClear()
    await store.send({ sessionId: 'session-1', text: 'Continue', tools: [] })
    expect(getToolsByNamesMock).toHaveBeenCalledWith([])
    getToolsByNamesMock.mockClear()
    await store.retry({ sessionId: 'session-1', index: 1 })
    expect(getToolsByNamesMock).toHaveBeenCalledWith([])
    await expect(store.rerunToolCall({
      sessionId: 'session-1',
      toolCallId: 'call-1',
      toolName: 'computer_use',
      args: '{}',
      tools: [],
    })).rejects.toThrow('Select this tool before running it again.')
  })

  // https://github.com/moeru-ai/airi/pull/2394#discussion_r3883162024
  it('restarts chat consumers when this renderer becomes the leader', async () => {
    // ROOT CAUSE:
    //
    // The application stopped observing chat leadership changes. If the Web
    // leader closed, the promoted renderer kept the replicated session state
    // but did not start a new cloud WebSocket.
    //
    // The chat store now owns the leadership subscription. It starts the
    // session consumers after promotion and stops local consumers after
    // demotion or disposal.
    let leadershipListener: ((isLeader: boolean) => void) | undefined
    const stopLeadershipListener = vi.fn()
    const syncedPinia: SyncedPiniaRuntime = {
      addRole: vi.fn(() => vi.fn()),
      dispose: vi.fn(),
      getLeaderId: vi.fn(),
      getParticipantCount: vi.fn(() => 1),
      getParticipants: vi.fn(() => []),
      getRoles: vi.fn(() => []),
      isLeader: vi.fn(() => false),
      onCoordinationChange: vi.fn(() => vi.fn()),
      onLeadershipChange: vi.fn((listener) => {
        leadershipListener = listener
        listener(false)
        return stopLeadershipListener
      }),
      participantId: 'chat-test',
      plugin: vi.fn(),
    }
    const store = useChatStore()

    await store.initialize(syncedPinia)

    expect(initializeSessionMock).toHaveBeenCalledOnce()
    expect(disposeSessionMock).toHaveBeenCalledOnce()
    expect(ensureCurrentSessionMock).not.toHaveBeenCalled()

    leadershipListener?.(true)
    await vi.waitFor(() => expect(ensureCurrentSessionMock).toHaveBeenCalledOnce())

    leadershipListener?.(false)
    expect(disposeSessionMock).toHaveBeenCalledTimes(2)

    store.dispose()
    expect(stopLeadershipListener).toHaveBeenCalledOnce()
    expect(disposeSessionMock).toHaveBeenCalledTimes(3)
  })

  it('passes the current consciousness reasoning option to the chat provider', async () => {
    const settings = useConsciousnessSettingsStore()
    await settings.setReasoning(true)
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    await store.send({ sessionId: 'session-1', text: 'reply without changing provider defaults' })

    expect(getChatProviderInstanceMock).toHaveBeenCalledWith('mock-provider', { reasoning: 'enabled' })
    await settings.setReasoning(false)
  })

  it('passes a native reply relation to the chat runtime', async () => {
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt', createdAt: 1, id: 'system' },
      { role: 'assistant', content: 'Earlier answer', slices: [], tool_results: [], id: 'assistant-1' },
    ]
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()

    await store.send({
      sessionId: 'session-1',
      text: 'My follow-up',
      replyToMessageId: 'assistant-1',
    })

    expect(sessionMessages['session-1']?.find(message => message.role === 'user')).toMatchObject({
      content: 'My follow-up',
      replyToMessageId: 'assistant-1',
    })
  })

  // https://github.com/moeru-ai/airi/issues/2085
  it('hydrates the target session before sending for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // A synchronized follower could target a session known only by metadata.
    // Reading through getSessionMessages before hydration created a fresh
    // system-only history that could overwrite the persisted conversation.
    delete sessionMessages['session-2']
    loadSessionMock.mockImplementationOnce(async () => {
      sessionMessages['session-2'] = [
        { role: 'system', content: 'persisted system prompt', createdAt: 1, id: 'system-2' },
      ]
      return true
    })
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()
    await store.send({ sessionId: 'session-2', text: 'continue persisted chat' })

    expect(loadSessionMock).toHaveBeenCalledWith('session-2')
    // The user message commits after the history loads, so the commit never writes a history that did not load.
    expect(loadSessionMock.mock.invocationCallOrder[0]).toBeLessThan(persistSessionMessagesMock.mock.invocationCallOrder[0])
    expect(sessionMessages['session-2']?.[0]).toMatchObject({
      content: 'persisted system prompt',
      id: 'system-2',
    })
  })

  // https://github.com/moeru-ai/airi/issues/2085
  it('does not create fallback history when target hydration fails for Issue #2085', async () => {
    delete sessionMessages['session-2']
    loadSessionMock.mockResolvedValueOnce(false)

    const store = useChatStore()
    await expect(
      store.send({ sessionId: 'session-2', text: 'do not overwrite history' }),
    )
      .rejects
      .toThrow('Failed to load the target chat session')

    expect(sessionMessages['session-2']).toBeUndefined()
  })

  it('forwards one correlation identity across the action and result events', async () => {
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'text-delta', text: 'ok' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()
    await store.ingest('hello', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    const userMessage = sessionMessages['session-1'].find(message => message.role === 'user')
    expect(chatAnalyticsMocks.trackMessageRound).toHaveBeenCalledWith(expect.objectContaining({
      conversation_id: 'session-1',
      round_id: userMessage?.id,
      turn_index: 1,
    }))
  })

  it('keeps custom and official provider usage in completed message rounds', async () => {
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'text-delta', text: 'ok' })
      await options.onStreamEvent({ type: 'finish' })
      await options.onUsage({
        inputTokens: 12,
        outputTokens: 8,
        totalTokens: 20,
        source: 'reported',
      })
    })

    const store = useChatStore()
    await store.ingest('custom turn', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(chatAnalyticsMocks.trackMessageRound).toHaveBeenCalledTimes(1)
    expect(chatAnalyticsMocks.trackMessageRound).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-test',
      usage_source: 'reported',
      input_tokens: 12,
      output_tokens: 8,
      total_tokens: 20,
    }))

    activeProviderRef.value = 'official-provider'
    await store.ingest('official turn', {
      model: 'chat-auto',
      chatProvider: provider,
    })

    expect(chatAnalyticsMocks.trackMessageRound).toHaveBeenCalledTimes(2)
    expect(chatAnalyticsMocks.trackMessageRound).toHaveBeenLastCalledWith(expect.objectContaining({
      model: 'chat-auto',
      total_tokens: 20,
    }))
    expect(llmStreamMock.mock.calls[1]?.[3]?.headers).toEqual({
      [AIRI_CHAT_APP_SURFACE_HEADER]: 'web',
      [AIRI_CHAT_SESSION_ID_HEADER]: 'session-1',
      [AIRI_CHAT_ROUND_ID_HEADER]: expect.any(String),
    })
  })

  it('uses turn_index on message_round instead of a second-turn alias', async () => {
    activeProviderRef.value = 'official-provider'
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'text-delta', text: 'ok' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()

    await store.ingest('first turn', {
      model: 'chat-auto',
      chatProvider: provider,
    })
    await store.ingest('second turn', {
      model: 'chat-auto',
      chatProvider: provider,
    })

    expect(chatAnalyticsMocks.trackMessageRound).toHaveBeenLastCalledWith(expect.objectContaining({
      conversation_id: 'session-1',
      round_id: expect.any(String),
      turn_index: 2,
      provider_type: 'official',
      trigger_method: 'text_input',
      trigger_type: 'user_flow_result',
    }))
  })

  // ROOT CAUSE:
  //
  // One successful send emitted both the canonical message/latency events
  // and four generic aliases, multiplying event volume without adding a
  // distinct product decision.
  it('does not emit redundant generic chat aliases for a successful send', async () => {
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'text-delta', text: 'ok' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()
    await store.ingest('hello', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(redundantChatAnalyticsMocks.trackChatStarted).not.toHaveBeenCalled()
    expect(redundantChatAnalyticsMocks.trackAssistantResponseCompleted).not.toHaveBeenCalled()
    expect(redundantChatAnalyticsMocks.trackChatFailed).not.toHaveBeenCalled()
    expect(redundantChatAnalyticsMocks.trackFeatureUsed).not.toHaveBeenCalled()
  })

  it('forwards later-turn failures to the canonical round failure event', async () => {
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'text-delta', text: 'ok' })
      await options.onStreamEvent({ type: 'finish' })
    })
    llmStreamMock.mockRejectedValueOnce(new Error('later turn rejected'))

    const store = useChatStore()
    await store.ingest('first turn', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    await expect(store.ingest('second turn', {
      model: 'gpt-test',
      chatProvider: provider,
    })).rejects.toThrow('later turn rejected')

    expect(chatAnalyticsMocks.trackMessageRoundFailed).toHaveBeenCalledWith({
      conversation_id: 'session-1',
      error_code: 'llm_response_failed',
      failure_stage: 'llm_response',
      input_mode: 'text_input',
      model_id: 'gpt-test',
      provider_id: 'mock-provider',
      round_id: expect.any(String),
      source: 'text',
      turn_index: 2,
      trigger_method: 'text_input',
      trigger_type: 'user_flow_result',
    })
  })

  // ROOT CAUSE:
  //
  // The stream store displayed received text, but a later transport failure
  // removed it and left only the error item in durable history.
  //
  // The failed turn now keeps its incomplete assistant output before the error
  // so users can read what arrived and retry the whole turn when needed.
  it('keeps partial assistant output before the send error', async () => {
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'text-delta', text: 'partial reply' })
      throw new Error('stream interrupted')
    })

    const store = useChatStore()
    await expect(store.send({
      sessionId: 'session-1',
      text: 'show partial output',
    })).rejects.toThrow('stream interrupted')

    expect(sessionMessages['session-1']?.slice(-3)).toMatchObject([
      { role: 'user', content: 'show partial output' },
      { role: 'assistant', interrupted: true, content: 'partial ' },
      { role: 'error', content: 'stream interrupted', id: expect.any(String), createdAt: expect.any(Number) },
    ])

    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'text-delta', text: 'complete reply' })
      await options.onStreamEvent?.({ type: 'finish' })
    })
    await store.retry({ sessionId: 'session-1', index: 3 })

    expect(sessionMessages['session-1']?.slice(1)).toMatchObject([
      { role: 'user', content: 'show partial output' },
      { role: 'assistant', content: 'complete reply' },
    ])
  })

  it('stores the origin of a failed send with the error, not only its text', async () => {
    llmStreamMock.mockImplementationOnce(async () => {
      throw new HttpError({ body: '{}', headers: new Headers(), status: 401 })
    })

    const store = useChatStore()
    await expect(store.send({ sessionId: 'session-1', text: 'hello' })).rejects.toThrow('HTTP 401')

    await vi.waitFor(() => expect(sessionMessages['session-1']?.at(-1)).toMatchObject({
      role: 'error',
      content: 'HTTP 401: {}',
      failure: { origin: 'upstream', status: 401 },
    }))
  })

  // ROOT CAUSE:
  // Retry dropped the interrupted call and submitted the same request without its execution history.
  it('keeps an interrupted desktop action and refuses retry from the prompt, reply or error', async () => {
    llmStreamMock.mockImplementationOnce(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'tool-call', toolCallId: 'one', toolCallType: 'function', toolName: 'computer_act', args: '{}' })
      throw new Error('stream interrupted')
    })
    const store = useChatStore()
    await expect(store.send({ sessionId: 'session-1', text: 'Save this file' })).rejects.toThrow('stream interrupted')
    const history = sessionMessages['session-1']!
    expect(history.slice(1)).toMatchObject([
      { role: 'user' },
      { role: 'assistant', interrupted: true, slices: [{ type: 'tool-call', toolCall: { toolName: 'computer_act' } }] },
      { role: 'error' },
    ])
    for (const index of [3, 2, 1]) {
      await expect(store.retry({ sessionId: 'session-1', index })).rejects.toThrow('stage.chat.actions.retry-desktop-action')
      expect(sessionMessages['session-1']).toBe(history)
    }
    expect(llmStreamMock).toHaveBeenCalledOnce()
  })

  it('rejects retry when an error follows a completed assistant turn', async () => {
    const store = useChatStore()
    sessionMessages['session-1'] = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'complete reply', slices: [{ type: 'text', text: 'complete reply' }], tool_results: [] },
      { role: 'error', content: 'Provider configuration failed' },
    ]

    await expect(store.retry({ sessionId: 'session-1', index: 3 })).rejects.toThrow('Retry target has no retriable source message')
    expect(sessionMessages['session-1']).toHaveLength(4)
    expect(llmStreamMock).not.toHaveBeenCalled()
  })

  // The composer shows a failed send that the history does not show (Issue #3766). It must not show an error twice.
  it('tells which send errors the history already shows', async () => {
    const store = useChatStore()
    llmStreamMock.mockRejectedValueOnce(new Error('stream interrupted'))
    const turnError = await store.send({ sessionId: 'session-1', text: 'hello' }).catch((error: unknown) => error)

    expect(sessionMessages['session-1']?.at(-1)).toMatchObject({ role: 'error', content: 'stream interrupted' })
    expect(store.isSendErrorHandled(turnError)).toBe(true)

    sessionMetas['session-1'] = { ...sessionMetas['session-1']!, archivedAt: 1 }
    const refusal = await store.send({ sessionId: 'session-1', text: 'hello again' }).catch((error: unknown) => error)

    expect(refusal).toBeInstanceOf(Error)
    expect(store.isSendErrorHandled(refusal)).toBe(false)
  })

  // In Electron, `send` runs in the leader window. The follower gets a clone of the rejection.
  // A cloned Error keeps only a built-in name, so the shown send error must keep its name when it is cloned.
  it('tells which send errors the history already shows when a follower window sends', async () => {
    const namespace = `chat-send-error:${crypto.randomUUID()}`
    const leaderPinia = createPinia()
    const leaderRuntime = createSyncedPiniaPlugin({
      callTimeout: 1000,
      leadership: 'leader-only',
      namespace,
    })
    leaderPinia.use(leaderRuntime.plugin)
    createApp({}).use(leaderPinia)

    const followerPinia = createPinia()
    const followerRuntime = createSyncedPiniaPlugin({
      callTimeout: 1000,
      leadership: 'follower-only',
      namespace,
    })
    followerPinia.use(followerRuntime.plugin)
    createApp({}).use(followerPinia)

    try {
      await vi.waitFor(() => expect(leaderRuntime.isLeader()).toBe(true))

      setActivePinia(leaderPinia)
      const leaderStore = useChatStore()

      setActivePinia(followerPinia)
      const followerStore = useChatStore()
      await vi.waitFor(() => expect(followerRuntime.getLeaderId()).toBe(leaderRuntime.participantId))

      llmStreamMock.mockRejectedValueOnce(new Error('stream interrupted'))
      const turnError = await followerStore.send({ sessionId: 'session-1', text: 'hello' }).catch((error: unknown) => error)

      expect(llmStreamMock).toHaveBeenCalledOnce()
      expect(sessionMessages['session-1']?.at(-1)).toMatchObject({ role: 'error', content: 'stream interrupted' })
      expect(turnError).toMatchObject({ message: 'stream interrupted' })
      expect(followerStore.isSendErrorHandled(turnError)).toBe(true)

      sessionMetas['session-1'] = { ...sessionMetas['session-1']!, archivedAt: 1 }
      const historyLength = sessionMessages['session-1']?.length
      const refusal = await followerStore.send({ sessionId: 'session-1', text: 'hello again' }).catch((error: unknown) => error)

      expect(refusal).toBeInstanceOf(Error)
      expect(sessionMessages['session-1']).toHaveLength(historyLength!)
      expect(followerStore.isSendErrorHandled(refusal)).toBe(false)
      expect(leaderStore.activeTurns).toEqual([])
    }
    finally {
      followerRuntime.dispose()
      leaderRuntime.dispose()
      disposePinia(followerPinia)
      disposePinia(leaderPinia)
    }
  })

  // ROOT CAUSE:
  //
  // The card prompt was snapshotted into the session's first message and rewritten on card edits.
  // A switch rewrote the visible session, and other sessions kept stale identities.
  //
  // We fixed this by reading the session persona's prompt when each run starts. History stores no identity.
  // https://github.com/moeru-ai/airi/issues/1995
  it('reads an edited card prompt for the next run without touching the history', async () => {
    const systemTexts: string[] = []
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, context: Conversation, options: any) => {
      const system = context.turns.find(turn => turn.type === 'system')
      systemTexts.push(system?.type === 'system' && system.content[0]?.type === 'text' ? system.content[0].text : '')
      await options.onStreamEvent({ type: 'finish' })
    })
    const store = useChatStore()

    await store.ingest('first', { model: 'gpt-test', chatProvider: provider })
    cardPrompt.value = 'edited prompt'
    await store.ingest('second', { model: 'gpt-test', chatProvider: provider })

    // The owner's run reads the memory index after the identity. Reply cards, questions, and recipe proposals are on by
    // default, so it also reads when to draw a card, at the default frequency, how to ask, and when to propose a recipe.
    const after = `${composeMemoryPrompt('', { approvals: true, recipes: true })}${composeDrawCardPrompt('medium', { askQuestions: true })}${composeAskQuestionsPrompt()}${composeRecipeProposalPrompt()}`
    expect(systemTexts).toEqual([`${CHAT_FORMAT_RULES}system prompt${after}`, `${CHAT_FORMAT_RULES}edited prompt${after}`])
  })

  it('keeps hook order and composes context prompt after system message', async () => {
    const contextsSnapshot = {
      'system:weather': [
        {
          id: 'weather',
          contextId: 'system:weather',
          source: 'ReplaceSelf',
          text: 'sunny',
          createdAt: 456,
        },
      ],
    }

    getContextsSnapshotMock.mockReturnValue(contextsSnapshot)

    let composedMessages: Turn[] = []
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, context: Conversation, options: any) => {
      composedMessages = context.turns
      expect(options.waitForTools).toBe(true)
      expect(options.captureToolErrors).toBeUndefined()

      await options.onStreamEvent({ type: 'text-delta', text: 'hello' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()
    const hookOrder: string[] = []

    store.onBeforeMessageComposed(async () => {
      hookOrder.push('before-compose')
    })
    store.onAfterMessageComposed(async () => {
      hookOrder.push('after-compose')
    })
    store.onBeforeSend(async () => {
      hookOrder.push('before-send')
    })
    store.onTokenLiteral(async () => {
      hookOrder.push('token-literal')
    })
    store.onStreamEnd(async () => {
      hookOrder.push('stream-end')
    })
    store.onAssistantResponseEnd(async () => {
      hookOrder.push('assistant-end')
    })
    store.onAfterSend(async () => {
      hookOrder.push('after-send')
    })
    store.onAssistantMessage(async () => {
      hookOrder.push('assistant-message')
    })
    store.onChatTurnComplete(async () => {
      hookOrder.push('turn-complete')
    })

    await store.ingest('hello from user', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(store.activeTurns).toEqual([])
    expect(trackFirstMessageMock).toHaveBeenCalledOnce()
    // Datetime is no longer pushed through ingestContextMessage; it is now
    // applied at message-assembly time as per-message [HH:MM] prefixes. The
    // runtime-rule and Minecraft providers are disabled in this test.
    expect(ingestContextMessageMock).not.toHaveBeenCalled()
    expect(persistSessionMessagesMock).toHaveBeenCalledWith('session-1')
    expect(hookOrder).toEqual([
      'before-compose',
      'after-compose',
      'before-send',
      'token-literal',
      'stream-end',
      'assistant-end',
      'after-send',
      'assistant-message',
      'turn-complete',
    ])

    expect(composedMessages).toHaveLength(2)
    expect(composedMessages[0]).toMatchObject({ type: 'system' })
    expect(composedMessages[1]).toMatchObject({ type: 'user' })
    const [llmBegin] = spanBegins(AgentNames.ModelRequest)
    expect(llmBegin?.parentSpanId).toEqual(expect.any(String))
    expect(llmBegin?.ids?.[VoiceIdKeys.Turn]).toEqual(expect.any(String))
    expect(llmBegin?.attrs?.[AgentAttributes.LLMInputMessageCount]).toBe(2)
    expect(llmBegin?.attrs?.[AgentAttributes.LLMInputUserMessageCount]).toBe(1)
    expect(llmBegin?.attrs?.[AgentAttributes.LLMInputMessageRoles]).toEqual(['system', 'user'])
    const [llmEnd] = spanEnds(llmBegin!.spanId)
    expect(llmEnd?.attrs?.[AgentAttributes.LLMOutputChunkCount]).toBe(1)
    expect(llmEnd?.attrs?.[AgentAttributes.LLMOutputChunkLengths]).toEqual([5])
    expect(llmEnd?.attrs?.[AgentAttributes.LLMTextLength]).toBe(5)

    // Identity comes from the session's persona at request time, after the format rules.
    // Per-message time prefixes keep the static card prompt cacheable across day boundaries.
    if (composedMessages[0].type !== 'system' || composedMessages[1].type !== 'user')
      throw new Error('Expected system and user turns')
    expect(composedMessages[0].content).toEqual([
      { type: 'text', text: `${CHAT_FORMAT_RULES}system prompt${composeMemoryPrompt('', { approvals: true, recipes: true })}${composeDrawCardPrompt('medium', { askQuestions: true })}${composeAskQuestionsPrompt()}${composeRecipeProposalPrompt()}` },
      { type: 'text', text: '\n\nPlugin toolset guidance.' },
    ])
    expect(composedMessages[1].content[0]).toMatchObject({
      type: 'text',
      text: expect.stringMatching(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] hello from user$/),
    })
    expect(composedMessages[1].content[1]).toEqual({
      type: 'runtime-context',
      entries: [{ source: 'system:weather', text: 'sunny' }],
    })
  })

  // ROOT CAUSE:
  //
  // Muted speech dispatches special tokens without opening a TTS session.
  // Without a turn id in the hook context, an unhandled plugin CALL cannot be
  // correlated and relayed to a handler in another Electron renderer.
  it('emits special tokens with a stable turn id for cross-renderer routing', async () => {
    getContextsSnapshotMock.mockReturnValue({})
    llmStreamMock.mockImplementationOnce(async (_model, _provider, _messages, options) => {
      await options.onStreamEvent({ type: 'text-delta', text: '<|CALL ["plugin.action"]|>' })
    })

    const store = useChatStore()
    const specialHook = vi.fn()
    store.onTokenSpecial(specialHook)

    await store.ingest('trigger special', {
      chatProvider: provider,
      model: 'mock-model',
    })

    expect(specialHook).toHaveBeenCalledWith('<|CALL ["plugin.action"]|>', expect.objectContaining({
      contexts: {},
      turnId: expect.any(String),
    }))
    expect(specialHook.mock.calls[0]?.[1].turnId.length).toBeGreaterThan(0)
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743261505
  it('preserves a synchronized sending snapshot without replaying it through the follower runtime for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Applying a running snapshot invoked the follower's idle runtime, whose
    // derived state cleared the synchronized stream payload and could target
    // that follower's unrelated local selection.
    const store = useChatStore()
    store.$patch({
      sending: true,
      activeSendSessionId: 'session-b',
      activeTurns: [{ sessionId: 'session-b', turnId: 'turn-b' }],
    })
    await nextTick()

    expect(store.sending).toBe(true)
    expect(store.activeSendSessionId).toBe('session-b')
    expect(store.activeTurns).toEqual([{ sessionId: 'session-b', turnId: 'turn-b' }])
    expect(store.$state).not.toHaveProperty('activeStreamingMessage')
  })

  it('links the turn to the voice input that has its turn ID', async () => {
    const store = useChatStore()
    await store.ingest('spoken text', { model: 'gpt-test', chatProvider: provider })

    const [turn] = spanBegins(AgentNames.ChatTurn)
    const turnId = turn?.ids?.[VoiceIdKeys.Turn]
    expect(turnId).toEqual(expect.any(String))
    expect(turnId).not.toBe('')
    expect(turn?.links).toContainEqual({ rel: 'caused-by', to: { key: VoiceIdKeys.Input, id: turnId } })
  })

  it('reuses the chat turn span that the speech output opened before the stream', async () => {
    const store = useChatStore()
    const speechParent = store.openTurnSpan({ sessionId: 'session-1', turnId: 'spoken-turn' })
    await store.send({ sessionId: 'session-1', messageId: 'spoken-turn', text: 'Spoken' })

    const turns = spanBegins(AgentNames.ChatTurn)
    expect(turns).toHaveLength(1)
    expect(turns[0]?.spanId).toBe(speechParent.spanId)
    expect(spanBegins(AgentNames.ModelRequest)[0]?.parentSpanId).toBe(speechParent.spanId)
    expect(spanEnds(speechParent.spanId)).toHaveLength(1)
  })

  it('records the IDs and the final status of a turn on its span', async () => {
    llmStreamMock.mockImplementationOnce(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    llmStreamMock.mockImplementationOnce(async () => {
      throw new Error('upstream failed')
    })

    const store = useChatStore()
    await store.send({ sessionId: 'session-1', text: 'Succeed' })
    await store.send({ sessionId: 'session-1', text: 'Fail' }).catch(() => {})

    const turns = spanBegins(AgentNames.ChatTurn)
    expect(turns).toHaveLength(2)
    expect(turns[0]?.ids).toEqual({ [VoiceIdKeys.Conversation]: 'session-1', [VoiceIdKeys.Turn]: expect.any(String) })
    expect(turns[0]?.attrs?.[ATTR_GEN_AI_CONVERSATION_ID]).toBe('session-1')
    expect(spanEnds(turns[0]!.spanId)[0]?.status).toBe('ok')
    expect(spanEnds(turns[1]!.spanId)[0]?.status).toBe('error')
  })

  it('does not end the owned turn span when external sending mirror is cleared mid-send', async () => {
    let releaseStream: (() => void) | undefined
    llmStreamMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseStream = resolve
      })
    })

    const store = useChatStore()
    const send = store.ingest('hold stream', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    await vi.waitFor(() => {
      expect(store.sending).toBe(true)
    })
    await vi.waitFor(() => {
      expect(spanBegins(AgentNames.ChatTurn)).toHaveLength(1)
    })

    const turnSpanId = spanBegins(AgentNames.ChatTurn)[0]!.spanId

    store.sending = false
    await nextTick()

    expect(spanEnds(turnSpanId)).toHaveLength(0)

    releaseStream?.()
    await send

    expect(spanEnds(turnSpanId)).toHaveLength(1)
  })

  it('keeps a separate chat turn span for each concurrent session', async () => {
    const releases = new Map<string, () => void>()
    const llmParents = new Map<string, string | undefined>()
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      const sessionId = options.requestCorrelation!.conversationId
      // The model request span starts synchronously before the stream call, so it is the latest one.
      llmParents.set(sessionId, spanBegins(AgentNames.ModelRequest).at(-1)?.parentSpanId)
      await new Promise<void>(resolve => releases.set(sessionId, resolve))
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    const alice = store.send({ sessionId: 'session-1', text: 'For Alice' })
    const bob = store.send({ sessionId: 'session-2', text: 'For Bob' })
    await vi.waitFor(() => expect(releases.size).toBe(2))

    const aliceTurn = llmParents.get('session-1')!
    const bobTurn = llmParents.get('session-2')!
    const turnIds = spanBegins(AgentNames.ChatTurn).map(record => record.spanId)
    expect(turnIds).toContain(aliceTurn)
    expect(turnIds).toContain(bobTurn)
    expect(aliceTurn).not.toBe(bobTurn)

    releases.get('session-2')!()
    await bob

    expect(spanEnds(bobTurn)).toHaveLength(1)
    expect(spanEnds(aliceTurn)).toHaveLength(0)

    releases.get('session-1')!()
    await alice

    expect(spanEnds(aliceTurn)).toHaveLength(1)
  })

  it('ingests the runtime prompt before composing prompt snapshots', async () => {
    const runtimePromptContext = {
      id: 'airi-runtime-prompt-context',
      contextId: 'system:airi-runtime-prompt',
      strategy: 'replace-self',
      text: 'Start every reply with an ACT token.\n\nDo not use emojis.',
      createdAt: 123,
    }
    const minecraftContext = {
      id: 'minecraft-context',
      contextId: 'system:minecraft',
      strategy: 'replace-self',
      source: 'minecraft',
      text: 'player is near spawn',
      createdAt: 123,
    }
    let composedMessages: Turn[] = []

    createRuntimePromptContextMock.mockReturnValue(runtimePromptContext)
    createMinecraftContextMock.mockReturnValue(minecraftContext)
    getContextsSnapshotMock.mockReturnValue({
      'system:airi-runtime-prompt': [runtimePromptContext],
      'system:minecraft': [minecraftContext],
    })
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, context: Conversation, options: any) => {
      composedMessages = context.turns
      await options.onStreamEvent({ type: 'text-delta', text: 'minecraft reply' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()

    await store.ingest('where am I?', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    expect(createRuntimePromptContextMock).toHaveBeenCalledWith(expect.stringContaining('base.prompt.emotion'))
    expect(createRuntimePromptContextMock).toHaveBeenCalledWith(expect.stringContaining('base.prompt.emoji'))
    expect(ingestContextMessageMock).toHaveBeenCalledTimes(2)
    expect(ingestContextMessageMock).toHaveBeenNthCalledWith(1, runtimePromptContext)
    expect(ingestContextMessageMock).toHaveBeenNthCalledWith(2, minecraftContext)
    expect(ingestContextMessageMock.mock.invocationCallOrder[0]).toBeLessThan(
      getContextsSnapshotMock.mock.invocationCallOrder[0],
    )
    if (composedMessages[1].type !== 'user')
      throw new Error('Expected user turn')
    expect(composedMessages[1].content[1]).toEqual({
      type: 'runtime-context',
      entries: [
        { source: 'system:airi-runtime-prompt', text: runtimePromptContext.text },
        { source: 'system:minecraft', text: 'player is near spawn' },
      ],
    })
  })

  // ROOT CAUSE:
  // Every send drove the character voice, so a channel reply took over the owner's speech.
  it('gives the voice to the owner sessions and never to a scene', async () => {
    sessionMetas['scene-session'] = { sessionId: 'scene-session', userId: 'local', characterId: 'default', bindings: ['discord:channel:a'], createdAt: 1, updatedAt: 1 }
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, _messages: Conversation, options: StreamOptions) => {
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const speaks: Array<boolean | undefined> = []
    const store = useChatStore()
    store.onBeforeSend(async (_message, context) => {
      speaks.push(context.speaks)
    })

    await store.send({ sessionId: 'session-1', text: 'Hello' })
    await store.send({ sessionId: 'scene-session', text: 'Hello from Discord' })

    expect(speaks).toEqual([true, false])
  })

  it('adds account context only to the signed-in request without retaining it in the registry', async () => {
    const account = {
      id: 'account',
      contextId: 'system:user-account',
      strategy: 'replace-self',
      text: 'Account display name: "Alice". Edit it at /settings/account.',
      createdAt: 123,
    }
    const registry = {}
    // Registry reads return independent snapshots. Request overlays do not mutate the retained registry.
    getContextsSnapshotMock.mockImplementation(() => structuredClone(registry))
    createUserAccountContextMock.mockReturnValue(account)
    const prompts: string[] = []
    llmStreamMock.mockImplementation(async (_model: string, _provider: GenerationProvider, messages: Conversation, options: StreamOptions) => {
      prompts.push(JSON.stringify(messages))
      await options.onStreamEvent?.({ type: 'finish' })
    })
    const store = useChatStore()
    await store.ingest('hello', { model: 'gpt-test', chatProvider: provider })
    expect(prompts[0]).toContain('Alice')
    expect(prompts[0]).toContain('/settings/account')
    expect(registry).toEqual({})
    expect(ingestContextMessageMock).not.toHaveBeenCalledWith(account)

    createUserAccountContextMock.mockReturnValue(null)
    await store.ingest('hello again', { model: 'gpt-test', chatProvider: provider })
    expect(prompts[1]).not.toContain('system:user-account')
    expect(prompts[1]).not.toContain('Alice')
    expect(prompts[1]).not.toContain('/settings/account')
  })

  it('rejects cancelled queued sends before they start', async () => {
    let releaseFirstSend: (() => void) | undefined
    llmStreamMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })

    const store = useChatStore()
    const firstSend = store.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const secondSend = store.ingest('cancel me', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    await vi.waitFor(() => {
      expect(llmStreamMock).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(store.pendingQueuedSendCount).toBe(1)
    })
    await store.cancelPendingSends('session-1')
    releaseFirstSend?.()

    await expect(secondSend).rejects.toThrow('Chat session was reset before send could start')
    await firstSend
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3742939573
  it('does not recreate a deleted session when queued work is cancelled for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Cancelling queued work rejects the public send action. Its generic error
    // handler used to recreate a system-plus-error history after deletion,
    // leaving a ghost conversation that no longer had session metadata.
    let releaseFirstSend: (() => void) | undefined
    llmStreamMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })
    deleteSessionsMock.mockImplementationOnce(async () => {
      currentGeneration += 1
      delete sessionMessages['session-1']
    })

    const store = useChatStore()
    const firstSend = store.send({
      sessionId: 'session-1',
      text: 'active turn',
    })
    const activeOutcome = firstSend.then(
      () => 'resolved',
      error => errorMessageFrom(error) ?? 'unknown error',
    )
    const queuedSend = store.send({
      sessionId: 'session-1',
      text: 'must be cancelled',
    })
    const queuedOutcome = queuedSend.then(
      () => 'resolved',
      error => errorMessageFrom(error) ?? 'unknown error',
    )

    await vi.waitFor(() => {
      expect(llmStreamMock).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(store.pendingQueuedSendCount).toBe(1)
    })
    await store.deleteSession('session-1')

    expect(deleteSessionsMock).toHaveBeenCalledWith(['session-1'])
    expect(await queuedOutcome).toBe('Chat session was reset before send could start')
    expect(sessionMessages['session-1']).toBeUndefined()

    releaseFirstSend?.()
    expect(await activeOutcome).toBe('Chat session was removed before send completed')
    expect(llmStreamMock).toHaveBeenCalledTimes(1)
    expect(sessionMessages['session-1']).toBeUndefined()
  })

  it('mirrors pending queued send snapshots from the core runtime', async () => {
    let releaseFirstSend: (() => void) | undefined
    llmStreamMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })

    const queuedMessage = 'queued-message-'.repeat(12)
    const store = useChatStore()
    const firstSend = store.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const secondSend = store.ingest(queuedMessage, {
      model: 'gpt-test',
      chatProvider: provider,
      attachments: [
        {
          type: 'image',
          data: 'aW1hZ2U=',
          mimeType: 'image/png',
        },
      ],
      input: {
        type: 'input:text',
        data: {
          text: 'queued input',
        },
      },
    })

    await vi.waitFor(() => {
      expect(llmStreamMock).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(store.pendingQueuedSendCount).toBe(1)
    })

    expect(store.getPendingQueuedSendSnapshot()).toEqual([
      {
        sessionId: 'session-1',
        generation: 1,
        cancelled: false,
        messagePreview: queuedMessage.slice(0, 120),
        hasAttachments: true,
        inputType: 'input:text',
      },
    ])

    await store.cancelPendingSends('session-1')
    releaseFirstSend?.()

    await expect(secondSend).rejects.toThrow('Chat session was reset before send could start')
    await firstSend
  })

  it('rejects stale generation sends before performSend starts', async () => {
    let releaseFirstSend: (() => void) | undefined
    llmStreamMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve
      })
    })

    const store = useChatStore()
    const firstSend = store.ingest('hold queue', {
      model: 'gpt-test',
      chatProvider: provider,
    })
    const secondSend = store.ingest('stale request', {
      model: 'gpt-test',
      chatProvider: provider,
    })

    await vi.waitFor(() => {
      expect(llmStreamMock).toHaveBeenCalledTimes(1)
    })
    await vi.waitFor(() => {
      expect(store.pendingQueuedSendCount).toBe(1)
    })
    currentGeneration = 2
    releaseFirstSend?.()

    await firstSend
    await expect(secondSend).rejects.toThrow('Chat session was reset before send could start')
    expect(llmStreamMock).toHaveBeenCalledTimes(1)
  })

  it('uses the forked session id and keeps the chat store contract keys', async () => {
    getContextsSnapshotMock.mockReturnValue({})
    forkSessionMock.mockResolvedValue('session-forked')
    llmStreamMock.mockImplementation(async (_model: string, _chatProvider: GenerationProvider, _messages: Conversation, options: any) => {
      await options.onStreamEvent({ type: 'text-delta', text: 'fork-reply' })
      await options.onStreamEvent({ type: 'finish' })
    })

    const store = useChatStore()

    expect(store.$id).toBe('chat')
    expect(typeof store.send).toBe('function')
    expect(typeof store.ingest).toBe('function')
    expect(typeof store.ingestOnFork).toBe('function')
    expect(typeof store.cancelPendingSends).toBe('function')
    expect(typeof store.onBeforeSend).toBe('function')
    expect(typeof store.emitBeforeSendHooks).toBe('function')

    await store.ingestOnFork('fork me', {
      model: 'gpt-test',
      chatProvider: provider,
    }, {
      fromSessionId: 'session-1',
      atIndex: 3,
      reason: 'retry',
      hidden: true,
    })

    expect(forkSessionMock).toHaveBeenCalledWith({
      fromSessionId: 'session-1',
      atIndex: 3,
      reason: 'retry',
      hidden: true,
    })
    // The send commits its user message to the forked session.
    expect(persistSessionMessagesMock).toHaveBeenCalledWith('session-forked')
  })

  // https://github.com/moeru-ai/airi/issues/2655
  // ROOT CAUSE:
  // `chat.submit` resolves on storage acceptance while LLM generation fails later in `request.done`,
  // so HTTP 402 responses never reached the voice host to pause continuous listening.
  it('emits voicePaymentRequired when a submitted voice turn fails with HTTP 402 (Issue #2655)', async () => {
    const events: Array<{ sessionId: string, turnId: string }> = []
    const stop = getSpeechBusContext().on(voicePaymentRequired, ({ body }) => {
      if (body)
        events.push(body)
    })
    try {
      const store = useChatStore()
      llmStreamMock.mockRejectedValueOnce(new HttpError({ body: '{"error":"PAYMENT_REQUIRED","message":"Insufficient flux"}', headers: new Headers(), status: 402 }))

      await store.submit({
        sessionId: 'session-1',
        messageId: 'voice-402',
        text: 'Background dialogue',
        inputMode: 'voice_dictation',
      })

      await vi.waitFor(() => expect(events).toEqual([{ sessionId: 'session-1', turnId: 'voice-402' }]))

      llmStreamMock.mockRejectedValueOnce(new HttpError({ body: '{}', headers: new Headers(), status: 500 }))

      await store.submit({
        sessionId: 'session-1',
        messageId: 'voice-500',
        text: 'Ordinary server error',
        inputMode: 'voice_dictation',
      })

      await vi.waitFor(() => expect(llmStreamMock).toHaveBeenCalledTimes(2))
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(events).toEqual([{ sessionId: 'session-1', turnId: 'voice-402' }])
    }
    finally {
      stop()
    }
  })

  it('suppresses error cards when a queued voice turn is cancelled silently (Issue #2655)', async () => {
    const firstTurn = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      started.resolve()
      await firstTurn.promise
      await options.onStreamEvent?.({ type: 'text-delta', text: 'done' })
      await options.onStreamEvent?.({ type: 'finish' })
    })

    const store = useChatStore()
    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-active',
      text: 'First turn',
      inputMode: 'voice_dictation',
    })
    await started.promise

    const queued = store.submit({
      sessionId: 'session-1',
      messageId: 'voice-queued',
      text: 'Queued turn',
      inputMode: 'voice_dictation',
    })
    await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

    await store.cancelTurn({ sessionId: 'session-1', turnId: 'voice-queued' }, { silent: true })
    await expect(queued).rejects.toThrow('Chat turn was cancelled before it started')
    firstTurn.resolve()

    await vi.waitFor(() => expect(sessionMessages['session-1'].some(message => message.role === 'assistant')).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(llmStreamMock).toHaveBeenCalledTimes(1)
    expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toEqual([])
  })

  it('cancels queued automatic voice turns synchronously before the FIFO advances after HTTP 402 (Issue #2655)', async () => {
    const events: Array<{ sessionId: string, turnId: string }> = []
    const stop = getSpeechBusContext().on(voicePaymentRequired, ({ body }) => {
      if (body)
        events.push(body)
    })
    try {
      const firstTurn = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      llmStreamMock.mockImplementationOnce(async () => {
        started.resolve()
        await firstTurn.promise
        throw new HttpError({ body: '{"error":"PAYMENT_REQUIRED","message":"Insufficient flux"}', headers: new Headers(), status: 402 })
      })

      const store = useChatStore()
      await store.submit({
        sessionId: 'session-1',
        messageId: 'voice-active-402',
        text: 'First movie line',
        inputMode: 'voice_dictation',
        automatic: true,
      })
      await started.promise

      const queued = store.submit({
        sessionId: 'session-1',
        messageId: 'voice-queued-auto',
        text: 'Second movie line',
        inputMode: 'voice_dictation',
        automatic: true,
      })
      await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

      // Trigger 402 without any remote voice host mounted or sending cancelTurn RPCs.
      firstTurn.resolve()

      await expect(queued).rejects.toThrow('HTTP 402 payment required')
      await vi.waitFor(() => expect(events).toEqual([{ sessionId: 'session-1', turnId: 'voice-active-402' }]))
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(llmStreamMock).toHaveBeenCalledTimes(1)
      expect(sessionMessages['session-1'].some(message => message.id === 'voice-queued-auto')).toBe(false)
      expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toHaveLength(1)
    }
    finally {
      stop()
    }
  })

  it('keeps the failed turn error card if a silent cancellation races while storing partial output (Issue #2655)', async () => {
    const storeWriteStarted = Promise.withResolvers<void>()
    const releaseStoreWrite = Promise.withResolvers<void>()
    persistAssistantMessageMock.mockImplementationOnce(async () => {
      storeWriteStarted.resolve()
      await releaseStoreWrite.promise
    })

    const store = useChatStore()
    const firstTurn = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      started.resolve()
      await options.onStreamEvent?.({ type: 'text-delta', text: 'partial reply ' })
      await firstTurn.promise
      throw new HttpError({ body: '{"error":"PAYMENT_REQUIRED"}', headers: new Headers(), status: 402 })
    })

    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-partial-402',
      text: 'First line',
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-partial',
    })
    await started.promise

    const queued = store.submit({
      sessionId: 'session-1',
      messageId: 'voice-queued-after-partial',
      text: 'Second line',
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-partial',
    })
    await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

    firstTurn.resolve()
    await expect(queued).rejects.toThrow('HTTP 402 payment required')
    await storeWriteStarted.promise

    // Simulate the remote voice host pausing from the queued rejection and cancelling turn 1 while its partial output writes.
    await store.cancelTurn({ sessionId: 'session-1', turnId: 'voice-partial-402' }, { silent: true })
    releaseStoreWrite.resolve()

    await vi.waitFor(() => expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toHaveLength(1))
    expect(sessionMessages['session-1'].some(message => message.role === 'assistant' && message.interrupted)).toBe(true)
  })

  it('rejects late cross-window automatic submits from a paused epoch until resume rotates the epoch (Issue #2655)', async () => {
    const store = useChatStore()
    llmStreamMock.mockRejectedValueOnce(new HttpError({ body: '{"error":"PAYMENT_REQUIRED"}', headers: new Headers(), status: 402 }))

    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-epoch-1',
      text: 'First line',
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-paused',
    })
    await vi.waitFor(() => expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toHaveLength(1))

    // A second turn from the same epoch arrives after turn 1 already settled and cleared pending queues.
    await expect(store.submit({
      sessionId: 'session-1',
      messageId: 'voice-epoch-2-late',
      text: 'Late cross-tab line',
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-paused',
    })).rejects.toThrow('HTTP 402 payment required')

    expect(llmStreamMock).toHaveBeenCalledTimes(1)
    expect(sessionMessages['session-1'].some(message => message.id === 'voice-epoch-2-late')).toBe(false)

    // After explicit resume rotates the epoch id, new automatic sends proceed normally.
    llmStreamMock.mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
      await options.onStreamEvent?.({ type: 'text-delta', text: 'resumed' })
      await options.onStreamEvent?.({ type: 'finish' })
    })
    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-epoch-3-resumed',
      text: 'Resumed line',
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-resumed',
    })
    await vi.waitFor(() => expect(llmStreamMock).toHaveBeenCalledTimes(2))
  })

  it('cancels queued automatic turns synchronously when vision preprocessing fails with HTTP 402 (Issue #2655)', async () => {
    visionMocks.configured = true
    const visionStarted = Promise.withResolvers<void>()
    const finishVision = Promise.withResolvers<void>()
    visionMocks.runInference.mockImplementationOnce(async () => {
      visionStarted.resolve()
      await finishVision.promise
      throw new HttpError({ body: '{"error":"PAYMENT_REQUIRED"}', headers: new Headers(), status: 402 })
    })

    const store = useChatStore()
    await store.submit({
      sessionId: 'session-1',
      messageId: 'voice-vision-402',
      text: 'Describe this',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-vision',
    })
    await visionStarted.promise

    const queued = store.submit({
      sessionId: 'session-1',
      messageId: 'voice-queued-after-vision',
      text: 'Queued behind vision',
      inputMode: 'voice_dictation',
      automatic: true,
      automaticSessionId: 'auto-epoch-vision',
    })
    await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

    finishVision.resolve()

    await expect(queued).rejects.toThrow('HTTP 402 payment required')
    await vi.waitFor(() => expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toHaveLength(1))
    expect(llmStreamMock).not.toHaveBeenCalled()
    expect(sessionMessages['session-1'].some(message => message.id === 'voice-queued-after-vision')).toBe(false)
  })

  it('handles each HTTP 402 turn once so resuming during partial-output storage is not disrupted (Issue #2655)', async () => {
    const events: Array<{ sessionId: string, turnId: string, automaticSessionId?: string }> = []
    const stop = getSpeechBusContext().on(voicePaymentRequired, ({ body }) => {
      if (body)
        events.push(body)
    })
    try {
      const storeWriteStarted = Promise.withResolvers<void>()
      const releaseStoreWrite = Promise.withResolvers<void>()
      persistAssistantMessageMock.mockImplementationOnce(async () => {
        storeWriteStarted.resolve()
        await releaseStoreWrite.promise
      })

      const store = useChatStore()
      const firstTurn = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      llmStreamMock
        .mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
          started.resolve()
          await options.onStreamEvent?.({ type: 'text-delta', text: 'partial reply ' })
          await firstTurn.promise
          throw new HttpError({ body: '{"error":"PAYMENT_REQUIRED"}', headers: new Headers(), status: 402 })
        })
        .mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
          await options.onStreamEvent?.({ type: 'text-delta', text: 'resumed reply' })
          await options.onStreamEvent?.({ type: 'finish' })
        })

      await store.submit({
        sessionId: 'session-1',
        messageId: 'voice-old-1',
        text: 'Old epoch line 1',
        inputMode: 'voice_dictation',
        automatic: true,
        automaticSessionId: 'epoch-old',
      })
      await started.promise

      const queuedOld = store.submit({
        sessionId: 'session-1',
        messageId: 'voice-old-2',
        text: 'Old epoch line 2',
        inputMode: 'voice_dictation',
        automatic: true,
        automaticSessionId: 'epoch-old',
      })
      await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

      firstTurn.resolve()
      await expect(queuedOld).rejects.toThrow('HTTP 402 payment required')
      await storeWriteStarted.promise

      // User resumes with a new listening epoch while turn 1 is still finishing storeInterruptedAssistant().
      const resumedTurn = store.submit({
        sessionId: 'session-1',
        messageId: 'voice-resumed-1',
        text: 'Resumed epoch line',
        inputMode: 'voice_dictation',
        automatic: true,
        automaticSessionId: 'epoch-new',
      })
      await vi.waitFor(() => expect(store.pendingQueuedSendCount).toBe(1))

      releaseStoreWrite.resolve()

      await expect(resumedTurn).resolves.toEqual({ sessionId: 'session-1', messageId: 'voice-resumed-1' })
      await vi.waitFor(() => expect(sessionMessages['session-1'].some(message => message.role === 'assistant' && message.content === 'resumed reply')).toBe(true))
      expect(llmStreamMock).toHaveBeenCalledTimes(2)
      expect(events).toEqual([{ sessionId: 'session-1', turnId: 'voice-old-1', automaticSessionId: 'epoch-old' }])
      expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toHaveLength(1)
    }
    finally {
      stop()
    }
  })

  it('emits voicePaymentRequired when a non-voice HTTP 402 halts a concurrent automatic voice turn (Issue #2655)', async () => {
    const events: Array<{ sessionId: string, turnId: string, automaticSessionId?: string }> = []
    const stop = getSpeechBusContext().on(voicePaymentRequired, ({ body }) => {
      if (body)
        events.push(body)
    })
    try {
      const voiceTurnStarted = Promise.withResolvers<void>()
      const releaseVoiceTurn = Promise.withResolvers<void>()
      let voiceAborted = false
      llmStreamMock
        .mockImplementationOnce(async (_model: string, _chatProvider: GenerationProvider, _context: Conversation, options: LlmStreamOptions) => {
          voiceTurnStarted.resolve()
          options.abortSignal?.addEventListener('abort', () => {
            voiceAborted = true
            releaseVoiceTurn.resolve()
          }, { once: true })
          await releaseVoiceTurn.promise
          options.abortSignal?.throwIfAborted()
        })
        .mockRejectedValueOnce(new HttpError({ body: '{"error":"PAYMENT_REQUIRED"}', headers: new Headers(), status: 402 }))

      const store = useChatStore()
      await store.submit({
        sessionId: 'session-2',
        messageId: 'voice-streaming-auto',
        text: 'Concurrent automatic voice turn',
        inputMode: 'voice_dictation',
        automatic: true,
        automaticSessionId: 'epoch-concurrent',
      })
      await voiceTurnStarted.promise

      // A typed text turn in another session hits HTTP 402 while the automatic voice turn is streaming.
      await store.submit({
        sessionId: 'session-1',
        messageId: 'typed-402',
        text: 'Typed prompt in another chat',
        inputMode: 'text_input',
      })

      await vi.waitFor(() => expect(events).toEqual([{
        sessionId: 'session-2',
        turnId: 'voice-streaming-auto',
        automaticSessionId: 'epoch-concurrent',
      }]))
      expect(voiceAborted).toBe(true)
      expect(sessionMessages['session-2'].filter(message => message.role === 'error')).toEqual([])
      expect(sessionMessages['session-1'].filter(message => message.role === 'error')).toHaveLength(1)
    }
    finally {
      stop()
    }
  })
})
