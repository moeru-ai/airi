import type { ChatStreamEvent, ChatStreamEventContext, ContextMessage, StreamingAssistantMessage } from '../../../types/chat'

import { ContextUpdateStrategy } from '@proj-airi/server-sdk'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, shallowRef } from 'vue'

import { chatAssetsRepo } from '../../../database/repos/chat-assets.repo'
import { storeChatAsset } from '../../../libs/chat-assets'
import { CHAT_STREAM_CHANNEL_NAME, CONTEXT_CHANNEL_NAME } from '../../chat/constants'
import { useConsciousnessStore } from '../../modules/consciousness'
import { useConsciousnessSettingsStore } from '../../modules/consciousness-settings'
import { useContextBridgeStore } from './context-bridge'
import { createContextChannel } from './context-channel'

type HookCallback = (...args: unknown[]) => Promise<void> | void

const contextUpdateHooks: HookCallback[] = []
const serverEventHooks = new Map<string, HookCallback[]>()

const chatContextIngestMock = vi.fn()
const showStreamMock = vi.fn()
const streamActiveTurns = shallowRef<Array<{ sessionId: string, turnId: string, message: StreamingAssistantMessage }>>([])
const finalizeStreamMock = vi.fn()
const resetStreamMock = vi.fn()
const refreshSessionMock = vi.fn()
const serverSendMock = vi.fn()
const ensureConnectedMock = vi.fn().mockResolvedValue(undefined)
const readyCallbacks = new Set<() => void>()
const onReadyMock = vi.fn((callback: () => void) => {
  readyCallbacks.add(callback)
  return () => {
    readyCallbacks.delete(callback)
  }
})
const onContextUpdateMock = vi.fn((callback: HookCallback) => registerHook(contextUpdateHooks, callback))
const onEventMock = vi.fn((eventName: string, callback: HookCallback) => registerServerEventHook(eventName, callback))
const getProviderInstanceMock = vi.fn()
const recordLifecycleMock = vi.fn()

let pinia: ReturnType<typeof createPinia>
let consciousness: ReturnType<typeof useConsciousnessStore>

const beforeComposeHooks: HookCallback[] = []
const afterComposeHooks: HookCallback[] = []
const beforeSendHooks: HookCallback[] = []
const afterSendHooks: HookCallback[] = []
const tokenLiteralHooks: HookCallback[] = []
const tokenTranslationHooks: HookCallback[] = []
const tokenSpecialHooks: HookCallback[] = []
const streamEndHooks: HookCallback[] = []
const assistantEndHooks: HookCallback[] = []
const assistantMessageHooks: HookCallback[] = []
const turnCompleteHooks: HookCallback[] = []

const activeSessionIdRef = ref('session-1')
const storedSessionMessages: Record<string, unknown[]> = {}
let currentGeneration = 7
const testChannels: Array<ReturnType<typeof createContextChannel>> = []

function registerHook(target: HookCallback[], callback: HookCallback) {
  target.push(callback)
  return () => {
    const index = target.indexOf(callback)
    if (index >= 0)
      target.splice(index, 1)
  }
}

function registerServerEventHook(eventName: string, callback: HookCallback) {
  const hooks = serverEventHooks.get(eventName) ?? []
  serverEventHooks.set(eventName, hooks)
  return registerHook(hooks, callback)
}

function createTestChannel(name: string) {
  const channel = createContextChannel()
  testChannels.push(channel)
  return {
    postMessage(message: ContextMessage | ChatStreamEvent) {
      return name === CONTEXT_CHANNEL_NAME
        ? channel.emitContext(message as ContextMessage)
        : channel.emitStream(message as ChatStreamEvent)
    },
  }
}

function collectChannelMessages<T>(name: string) {
  const messages: T[] = []
  const channel = createContextChannel()
  testChannels.push(channel)
  if (name === CONTEXT_CHANNEL_NAME) {
    channel.onContext((message) => {
      messages.push(message as T)
    })
  }
  else {
    channel.onStream((message) => {
      messages.push(message as T)
    })
  }
  return messages
}

function closeTestChannels() {
  for (const channel of testChannels) {
    channel.dispose(new Error('Context bridge contract test ended'))
  }
  testChannels.length = 0
}

/** A reply as the producing renderer sends it whole: its text, and any tool call before the text. */
function reply(text: string, toolCalls: string[] = []): StreamingAssistantMessage {
  return {
    role: 'assistant',
    id: 'reply-1',
    content: text,
    slices: [
      ...toolCalls.map(name => ({ type: 'tool-call' as const, toolCall: { toolCallId: `call-${name}`, toolCallType: 'function' as const, toolName: name, args: '{}' } })),
      ...(text ? [{ type: 'text' as const, text }] : []),
    ],
    tool_results: [],
  }
}

async function waitForBroadcastDelivery() {
  await new Promise(resolve => setTimeout(resolve, 50))
}

async function emitHooks(target: HookCallback[], ...args: unknown[]) {
  for (const callback of target) {
    await callback(...args)
  }
}

async function emitContextUpdate(event: unknown) {
  await emitHooks(contextUpdateHooks, event)
}

async function emitServerEvent(eventName: string, event: unknown) {
  await emitHooks(serverEventHooks.get(eventName) ?? [], event)
}

function createMetadata(extensionId: string, moduleId: string) {
  return {
    source: {
      id: moduleId,
      extension: {
        id: extensionId,
      },
    },
  }
}

function createContextMessage(overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === 'string' ? overrides.id : 'context-1'

  return {
    id,
    contextId: typeof overrides.contextId === 'string' ? overrides.contextId : id,
    strategy: ContextUpdateStrategy.AppendSelf,
    text: 'context text',
    createdAt: 1,
    ...overrides,
  }
}

function createContextUpdateEvent(overrides: Record<string, unknown> = {}) {
  const id = typeof overrides.id === 'string' ? overrides.id : 'context-1'

  return {
    type: 'context:update',
    source: 'extension-module-host',
    metadata: createMetadata('weather', 'station-1'),
    data: {
      id,
      contextId: id,
      strategy: ContextUpdateStrategy.AppendSelf,
      text: 'weather changed',
      ...overrides,
    },
  }
}

const chatOrchestratorMock = {
  activeSendSessionId: undefined as string | undefined,
  sending: false,
  send: vi.fn(),
  chatReadyFor: vi.fn<(sessionId: string) => boolean>(),
  cancelPendingSends: vi.fn(),
  cancelTurn: vi.fn(),

  onBeforeMessageComposed: (callback: HookCallback) => registerHook(beforeComposeHooks, callback),
  onAfterMessageComposed: (callback: HookCallback) => registerHook(afterComposeHooks, callback),
  onBeforeSend: (callback: HookCallback) => registerHook(beforeSendHooks, callback),
  onAfterSend: (callback: HookCallback) => registerHook(afterSendHooks, callback),
  onTokenLiteral: (callback: HookCallback) => registerHook(tokenLiteralHooks, callback),
  onTokenTranslation: (callback: HookCallback) => registerHook(tokenTranslationHooks, callback),
  onTokenSpecial: (callback: HookCallback) => registerHook(tokenSpecialHooks, callback),
  onStreamEnd: (callback: HookCallback) => registerHook(streamEndHooks, callback),
  onAssistantResponseEnd: (callback: HookCallback) => registerHook(assistantEndHooks, callback),
  onAssistantMessage: (callback: HookCallback) => registerHook(assistantMessageHooks, callback),
  onChatTurnComplete: (callback: HookCallback) => registerHook(turnCompleteHooks, callback),

  emitBeforeMessageComposedHooks: (...args: unknown[]) => emitHooks(beforeComposeHooks, ...args),
  emitAfterMessageComposedHooks: (...args: unknown[]) => emitHooks(afterComposeHooks, ...args),
  emitBeforeSendHooks: (...args: unknown[]) => emitHooks(beforeSendHooks, ...args),
  emitAfterSendHooks: (...args: unknown[]) => emitHooks(afterSendHooks, ...args),
  emitTokenLiteralHooks: (...args: unknown[]) => emitHooks(tokenLiteralHooks, ...args),
  emitTokenTranslationHooks: (...args: unknown[]) => emitHooks(tokenTranslationHooks, ...args),
  emitTokenSpecialHooks: (...args: unknown[]) => emitHooks(tokenSpecialHooks, ...args),
  emitStreamEndHooks: (...args: unknown[]) => emitHooks(streamEndHooks, ...args),
  emitAssistantResponseEndHooks: (...args: unknown[]) => emitHooks(assistantEndHooks, ...args),
}

vi.mock('@proj-airi/stage-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proj-airi/stage-shared')>()
  return {
    ...actual,
    isStageWeb: () => true,
    isStageTamagotchi: () => false,
  }
})

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock('../../character', () => ({
  useCharacterOrchestratorStore: () => ({
    handleSparkNotifyWithReaction: vi.fn(async (_event: unknown, options: { fallbackText: string }) => options.fallbackText),
  }),
}))

vi.mock('../../chat', () => ({
  useChatStore: () => chatOrchestratorMock,
}))

vi.mock('../../chat/context-store', () => ({
  useChatContextStore: () => ({
    ingestContextMessage: chatContextIngestMock,
  }),
}))

vi.mock('../../chat/session-store', () => ({
  useChatSessionStore: () => ({
    get activeSessionId() {
      return activeSessionIdRef.value
    },
    characterMembersOf: () => [],
    getSessionGenerationValue: () => currentGeneration,
    ensureBoundSession: async (binding: string) => `bound:${binding}`,
    getSessionMessagesIfLoaded: (sessionId: string) => storedSessionMessages[sessionId],
    refreshSession: (sessionId: string) => refreshSessionMock(sessionId),
  }),
}))

vi.mock('../../chat/stream-store', () => ({
  useChatStreamStore: () => ({
    get activeTurns() {
      return streamActiveTurns.value
    },
    get streamingMessage() {
      return showStreamMock.mock.lastCall?.[0]
    },
    set streamingMessage(message: StreamingAssistantMessage) {
      showStreamMock(message)
    },
    finalizeStream: finalizeStreamMock,
    resetStream: resetStreamMock,
  }),
}))

vi.mock('../../devtools/context-observability', () => ({
  useContextObservabilityStore: () => ({
    recordLifecycle: recordLifecycleMock,
  }),
}))

vi.mock('../../providers/provider', () => ({
  useProviderStore: () => ({
    configuredSpeechProvidersMetadata: [],
    getProviderConfig: vi.fn(() => ({})),
    getProviderInstance: getProviderInstanceMock,
    getChatProviderInstance: getProviderInstanceMock,
    providerRuntimeState: {},
  }),
}))

vi.mock('./channel-server', () => ({
  useModsServerChannelStore: () => ({
    ensureConnected: ensureConnectedMock,
    onReady: onReadyMock,
    onContextUpdate: onContextUpdateMock,
    onEvent: onEventMock,
    send: serverSendMock,
  }),
}))

describe('context bridge contract', () => {
  beforeEach(() => {
    localStorage.clear()
    pinia = createPinia()
    setActivePinia(pinia)
    consciousness = useConsciousnessStore(pinia)

    chatContextIngestMock.mockReset()
    showStreamMock.mockReset()
    streamActiveTurns.value = []
    finalizeStreamMock.mockReset()
    resetStreamMock.mockReset()
    refreshSessionMock.mockReset().mockResolvedValue(true)
    serverSendMock.mockReset()
    ensureConnectedMock.mockClear()
    ensureConnectedMock.mockResolvedValue(undefined)
    onReadyMock.mockClear()
    readyCallbacks.clear()
    onContextUpdateMock.mockClear()
    onEventMock.mockClear()
    getProviderInstanceMock.mockReset()
    recordLifecycleMock.mockReset()
    chatOrchestratorMock.send.mockReset().mockResolvedValue(undefined)
    chatOrchestratorMock.chatReadyFor.mockReset().mockReturnValue(true)
    chatOrchestratorMock.cancelPendingSends.mockReset().mockResolvedValue(undefined)
    chatOrchestratorMock.cancelTurn.mockReset().mockResolvedValue(undefined)

    consciousness.activeProvider = ''
    consciousness.activeModel = ''
    activeSessionIdRef.value = 'session-1'
    chatOrchestratorMock.activeSendSessionId = undefined
    currentGeneration = 7
    chatOrchestratorMock.sending = false

    beforeComposeHooks.length = 0
    afterComposeHooks.length = 0
    beforeSendHooks.length = 0
    afterSendHooks.length = 0
    tokenLiteralHooks.length = 0
    tokenTranslationHooks.length = 0
    tokenSpecialHooks.length = 0
    streamEndHooks.length = 0
    assistantEndHooks.length = 0
    assistantMessageHooks.length = 0
    turnCompleteHooks.length = 0
    contextUpdateHooks.length = 0
    serverEventHooks.clear()
  })

  afterEach(async () => {
    // A failed assertion skips the test's explicit disposal. Close the bridge
    // before its peers and Pinia scope so later tests cannot receive old hooks.
    await useContextBridgeStore(pinia).dispose()
    closeTestChannels()
    disposePinia(pinia)
    vi.restoreAllMocks()
    localStorage.clear()
  })

  // https://github.com/moeru-ai/airi/issues/2305
  // ROOT CAUSE:
  //
  // The bridge sent its consumer registration right after `ensureConnected()`.
  // That resolves at `module:authenticated`, while the transport still refuses sends.
  //
  // await serverChannelStore.ensureConnected()
  // registerConsumers()
  //
  // We fixed this by registering on each transport ready.
  // serverChannelStore.onReady(registerConsumers)
  it('registers chat-ingestion consumers on each transport ready for Issue #2305', async () => {
    const registrations = () => serverSendMock.mock.calls
      .filter(([event]) => event.type === 'module:consumer:register')
      .map(([event]) => event.data.event)

    await useContextBridgeStore().initialize()
    // The transport is not ready yet, so nothing may be registered.
    expect(registrations()).toEqual([])

    for (const callback of readyCallbacks) callback()
    expect(registrations()).toEqual(['input:text', 'input:text:voice', 'input:voice'])

    // Reconnect or replaced connection: the runtime lost the registry entry.
    for (const callback of readyCallbacks) callback()
    expect(registrations()).toHaveLength(6)
  })

  it('stops registering chat-ingestion consumers after dispose', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    await store.dispose()
    serverSendMock.mockClear()

    for (const callback of readyCallbacks) callback()

    expect(serverSendMock).not.toHaveBeenCalled()
  })

  it('registers chat-ingestion consumers with the priority that the window passes', async () => {
    await useContextBridgeStore().initialize({ consumerPriority: 1 })
    for (const callback of readyCallbacks) callback()

    const priorities = serverSendMock.mock.calls
      .filter(([event]) => event.type === 'module:consumer:register')
      .map(([event]) => event.data.priority)
    expect(priorities).toEqual([1, 1, 1])
  })

  it('lists the images and recordings of the turn in the chat message event', async () => {
    storedSessionMessages['session-1'] = [{
      id: 'turn-1',
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'airi-asset:image' } },
        { type: 'input_audio', input_audio: { data: 'airi-asset:voice', format: 'wav' } },
      ],
      audioTranscripts: ['hello there'],
    }]
    const store = useContextBridgeStore()
    await store.initialize()

    await emitHooks(assistantMessageHooks, { role: 'assistant', content: 'hi' }, 'hi', {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'look' },
      contexts: {},
      composedMessage: [],
    })

    const event = serverSendMock.mock.calls.find(([sent]) => sent.type === 'output:gen-ai:chat:message')?.[0]
    expect(event?.data['gen-ai:chat'].attachments).toEqual([
      { type: 'image', ref: 'airi-asset:image' },
      { type: 'audio', ref: 'airi-asset:voice', mimeType: 'audio/wav', transcript: 'hello there' },
    ])
    delete storedSessionMessages['session-1']
  })

  it('ignores an asset read that the server did not attribute to a module', async () => {
    const ref = await storeChatAsset(new Uint8Array([82, 73, 70, 70]), 'audio/wav', 'session-1')
    const store = useContextBridgeStore()
    await store.initialize()

    // The source claims a module, but the server-stamped sender names no announced module.
    await emitServerEvent('asset:get:request', {
      type: 'asset:get:request',
      data: { ref },
      metadata: { ...createMetadata('discord', 'discord-1'), event: { id: 'request-3' }, sender: { peerId: 'peer-8', modules: [] } },
    })
    await emitServerEvent('asset:get:request', {
      type: 'asset:get:request',
      data: { ref },
      metadata: { ...createMetadata('discord', 'discord-1'), event: { id: 'request-4' } },
    })

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(serverSendMock.mock.calls.filter(([event]) => event.type === 'asset:get:response')).toEqual([])
    await chatAssetsRepo.clear()
  })

  it('answers an asset read to the asking module only', async () => {
    const ref = await storeChatAsset(new Uint8Array([82, 73, 70, 70]), 'audio/wav', 'session-1')
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('asset:get:request', {
      type: 'asset:get:request',
      data: { ref },
      metadata: { ...createMetadata('discord', 'discord-1'), event: { id: 'request-1' }, sender: { peerId: 'peer-7', modules: ['discord'] } },
    })
    await emitServerEvent('asset:get:request', {
      type: 'asset:get:request',
      data: { ref: 'airi-asset:missing' },
      metadata: { ...createMetadata('discord', 'discord-1'), event: { id: 'request-2' }, sender: { peerId: 'peer-7', modules: ['discord'] } },
    })

    const answers = () => serverSendMock.mock.calls.filter(([event]) => event.type === 'asset:get:response')
    await vi.waitFor(() => expect(answers()).toHaveLength(2))
    expect(serverSendMock).toHaveBeenCalledWith({
      type: 'asset:get:response',
      data: { ref, mimeType: 'audio/wav', data: 'UklGRg==' },
      metadata: { event: { parentId: 'request-1' } },
      route: { destinations: ['peer:peer-7'] },
    })
    expect(serverSendMock).toHaveBeenCalledWith(expect.objectContaining({
      data: { ref: 'airi-asset:missing', error: expect.stringContaining('missing') },
      metadata: { event: { parentId: 'request-2' } },
    }))
    await chatAssetsRepo.clear()
  })

  it('sends input with a scene binding to the bound session', async () => {
    consciousness.activeProvider = 'mock-provider'
    consciousness.activeModel = 'mock-model'
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('input:text', {
      type: 'input:text',
      source: 'discord',
      metadata: createMetadata('discord', 'bot'),
      data: { text: 'hello', overrides: { binding: 'discord:channel:a' } },
    })

    expect(chatOrchestratorMock.send).toHaveBeenCalledTimes(1)
    expect(chatOrchestratorMock.send.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'bound:discord:channel:a' })
    await store.dispose()
  })

  // ROOT CAUSE: The stage registered as the chat-ingestion consumer of `input:text:voice`, but no handler read the event.
  // The server gave each transcript to the stage, and the stage dropped it without a reply or a warning.
  it('sends a voice transcript as voice input', async () => {
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('input:text:voice', {
      type: 'input:text:voice',
      source: 'discord',
      metadata: createMetadata('discord', 'bot'),
      data: { transcription: 'hello from voice', overrides: { binding: 'discord:channel:a' } },
    })

    expect(chatOrchestratorMock.chatReadyFor).toHaveBeenCalledWith('bound:discord:channel:a')
    expect(chatOrchestratorMock.send).toHaveBeenCalledTimes(1)
    expect(chatOrchestratorMock.send.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'bound:discord:channel:a',
      text: 'hello from voice',
      input: {
        type: 'input:text:voice',
        data: { transcription: 'hello from voice', overrides: { binding: 'discord:channel:a' } },
      },
    })
    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/3492#discussion_r4538897976
  // ROOT CAUSE: The gate read the selection of the consciousness store. That store holds the global default,
  // so an input for a character with its own chat model got no reply while the default was empty.
  it('sends input when the target session can send and the consciousness store has no selection', async () => {
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('input:text', {
      type: 'input:text',
      source: 'discord',
      metadata: createMetadata('discord', 'bot'),
      data: { text: 'hello', overrides: { binding: 'discord:channel:a' } },
    })

    expect(chatOrchestratorMock.chatReadyFor).toHaveBeenCalledWith('bound:discord:channel:a')
    expect(chatOrchestratorMock.send).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('does not send input when the target session cannot send', async () => {
    chatOrchestratorMock.chatReadyFor.mockReturnValue(false)
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('input:text', {
      type: 'input:text',
      source: 'discord',
      metadata: createMetadata('discord', 'bot'),
      data: { text: 'hello', overrides: { binding: 'discord:channel:a' } },
    })

    expect(chatOrchestratorMock.send).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('records core ingest result for broadcast context updates', async () => {
    chatContextIngestMock.mockReturnValueOnce({
      sourceKey: 'weather:station-1',
      mutation: 'append',
      entryCount: 2,
    })
    const store = useContextBridgeStore()
    await store.initialize()
    const contextSender = createTestChannel(CONTEXT_CHANNEL_NAME)

    contextSender.postMessage(createContextMessage({
      id: 'broadcast-context',
      metadata: createMetadata('weather', 'station-1'),
      text: 'broadcast weather',
    }))

    await vi.waitFor(() => {
      expect(chatContextIngestMock).toHaveBeenCalledTimes(1)
    })
    expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'store-ingested',
      channel: 'broadcast',
      sourceKey: 'weather:station-1',
      mutation: 'append',
      details: expect.objectContaining({
        entryCount: 2,
      }),
    }))

    await store.dispose()
  })

  it('records core ingest result for server context updates before broadcasting', async () => {
    chatContextIngestMock.mockReturnValueOnce({
      sourceKey: 'weather:station-1',
      mutation: 'replace',
      entryCount: 1,
    })
    const store = useContextBridgeStore()
    await store.initialize()

    await emitContextUpdate(createContextUpdateEvent({
      id: 'server-context',
      strategy: ContextUpdateStrategy.ReplaceSelf,
      text: 'server weather',
    }))

    expect(chatContextIngestMock).toHaveBeenCalledTimes(1)
    expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'store-ingested',
      channel: 'server',
      sourceKey: 'weather:station-1',
      mutation: 'replace',
      details: expect.objectContaining({
        entryCount: 1,
      }),
    }))
    expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'broadcast-posted',
      channel: 'broadcast',
      contextId: 'server-context',
    }))

    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/actions/runs/34237304157/job/102098223378
  // ROOT CAUSE:
  // The old consciousness mock omitted temperature and top-p. Input handling
  // failed before ingest. Use the real store and verify both request settings.
  it('records core ingest result for input context updates and forwards accepted updates', async () => {
    chatContextIngestMock.mockReturnValueOnce({
      sourceKey: 'weather:station-1',
      mutation: 'append',
      entryCount: 1,
    })
    consciousness.activeProvider = 'mock-provider'
    consciousness.activeModel = 'mock-model'
    consciousness.temperature = 0.3
    consciousness.topP = 0.8
    await useConsciousnessSettingsStore().setTemperatureEnabled(true)
    await useConsciousnessSettingsStore().setTopPEnabled(true)
    getProviderInstanceMock.mockResolvedValueOnce({})
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('input:text', {
      type: 'input:text',
      source: 'extension-module-host',
      metadata: createMetadata('weather', 'station-1'),
      data: {
        text: 'hello',
        contextUpdates: [
          {
            strategy: ContextUpdateStrategy.AppendSelf,
            text: 'input weather',
          },
        ],
      },
    })

    expect(chatContextIngestMock).toHaveBeenCalledTimes(1)
    expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'store-ingested',
      channel: 'input',
      sourceKey: 'weather:station-1',
      mutation: 'append',
      details: expect.objectContaining({
        entryCount: 1,
        inputType: 'input:text',
      }),
    }))
    expect(chatOrchestratorMock.send).toHaveBeenCalledTimes(1)
    expect(chatOrchestratorMock.send.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'session-1',
      text: 'hello',
      temperature: 0.3,
      topP: 0.8,
    })
    expect(chatOrchestratorMock.send.mock.calls[0]?.[0]?.input?.data.contextUpdates).toEqual([
      expect.objectContaining({
        contextId: expect.any(String),
        id: expect.any(String),
        text: 'input weather',
      }),
    ])

    await store.dispose()
  })

  it('records rejected lifecycle for broadcast ingest failures without interrupting the watcher', async () => {
    chatContextIngestMock.mockImplementationOnce(() => {
      throw new Error('Cannot clone broadcast context')
    })
    const store = useContextBridgeStore()
    await store.initialize()
    const contextSender = createTestChannel(CONTEXT_CHANNEL_NAME)

    contextSender.postMessage(createContextMessage({
      id: 'bad-broadcast-context',
      metadata: createMetadata('weather', 'station-1'),
      text: 'bad broadcast weather',
    }))

    await vi.waitFor(() => {
      expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
        phase: 'store-ingest-rejected',
        channel: 'broadcast',
        contextId: 'bad-broadcast-context',
        details: expect.objectContaining({
          errorMessage: 'Cannot clone broadcast context',
        }),
      }))
    })

    await store.dispose()
  })

  it('records rejected lifecycle and skips broadcast when server context ingest fails', async () => {
    chatContextIngestMock.mockImplementationOnce(() => {
      throw new Error('Cannot clone server context')
    })
    const postedContexts = collectChannelMessages(CONTEXT_CHANNEL_NAME)
    const store = useContextBridgeStore()
    await store.initialize()

    await emitContextUpdate(createContextUpdateEvent({
      id: 'bad-server-context',
      text: 'bad server weather',
    }))
    await waitForBroadcastDelivery()

    expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'store-ingest-rejected',
      channel: 'server',
      contextId: 'bad-server-context',
      details: expect.objectContaining({
        errorMessage: 'Cannot clone server context',
      }),
    }))
    expect(recordLifecycleMock).not.toHaveBeenCalledWith(expect.objectContaining({
      phase: 'broadcast-posted',
      contextId: 'bad-server-context',
    }))
    expect(postedContexts).toHaveLength(0)

    await store.dispose()
  })

  it('records rejected lifecycle and continues text ingestion when input context ingest fails', async () => {
    chatContextIngestMock.mockImplementationOnce(() => {
      throw new Error('Cannot clone input context')
    })
    consciousness.activeProvider = 'mock-provider'
    consciousness.activeModel = 'mock-model'
    getProviderInstanceMock.mockResolvedValueOnce({})
    const store = useContextBridgeStore()
    await store.initialize()

    await emitServerEvent('input:text', {
      type: 'input:text',
      source: 'extension-module-host',
      metadata: createMetadata('weather', 'station-1'),
      data: {
        text: 'hello',
        contextUpdates: [
          {
            strategy: ContextUpdateStrategy.AppendSelf,
            text: 'bad input weather',
          },
        ],
      },
    })

    expect(recordLifecycleMock).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'store-ingest-rejected',
      channel: 'input',
      details: expect.objectContaining({
        errorMessage: 'Cannot clone input context',
      }),
    }))
    expect(chatOrchestratorMock.send).toHaveBeenCalledTimes(1)
    expect(chatOrchestratorMock.send.mock.calls[0]?.[0]?.input?.data.contextUpdates).toEqual([])

    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743366445
  it('keeps a remote stream visible locally without publishing chat authority state for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Stage Pocket uses plain Pinia, so remote stream tokens update only the
    // local stream store. The history requires a sending flag, but writing
    // that flag to the synchronized chat store would let a follower overwrite
    // the elected authority's stream snapshot.
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)

    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    await vi.waitFor(() => {
      expect(store.isReceivingRemoteStream).toBe(true)
    })
    expect(chatOrchestratorMock.sending).toBe(false)

    streamSender.postMessage({ type: 'assistant-progress', message: reply('hello'), sessionId: 'session-1', context })
    await vi.waitFor(() => {
      expect(showStreamMock).toHaveBeenCalledWith(reply('hello'))
    })

    streamSender.postMessage({ type: 'assistant-end', message: 'final answer', sessionId: 'session-1', context })
    await vi.waitFor(() => {
      expect(resetStreamMock).toHaveBeenCalledTimes(1)
    })

    // The bridge should call resetStream on follower tabs, not finalizeStream,
    // to avoid corrupting history by persisting a duplicate assistant message.
    expect(finalizeStreamMock).not.toHaveBeenCalled()
    expect(chatOrchestratorMock.sending).toBe(false)
    expect(store.isReceivingRemoteStream).toBe(false)

    await store.dispose()
  })

  it('shows a remote stream in a minimal window without the server channel or chat hooks', async () => {
    // Minimal windows do not initialize the full runtime. Since #2771, live replies use the context channel,
    // not synchronized Pinia state. initializeStreamView receives that channel without server connections
    // or chat hooks, so these windows show partial replies without duplicate speech.
    const localTokenHook = vi.fn()
    const localTranslationHook = vi.fn()
    chatOrchestratorMock.onTokenLiteral(localTokenHook)
    chatOrchestratorMock.onTokenTranslation(localTranslationHook)
    const store = useContextBridgeStore()
    await store.initializeStreamView()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('hel'), sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'token-literal', literal: 'hel', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'token-translation', literal: '你好', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('hello'), sessionId: 'session-1', context })
    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledTimes(2))
    streamSender.postMessage({ type: 'assistant-end', message: 'hello', sessionId: 'session-1', context })
    await vi.waitFor(() => expect(refreshSessionMock).toHaveBeenCalledWith('session-1'))

    expect(showStreamMock).toHaveBeenNthCalledWith(1, reply('hel'))
    expect(showStreamMock).toHaveBeenNthCalledWith(2, reply('hello'))
    expect(localTokenHook).not.toHaveBeenCalled()
    expect(localTranslationHook).not.toHaveBeenCalled()
    expect(ensureConnectedMock).not.toHaveBeenCalled()
    expect(serverSendMock).not.toHaveBeenCalled()

    await store.dispose()
  })

  it('shows the tool calls of a remote reply before its text', async () => {
    // ROOT CAUSE:
    //
    // A stream view rebuilt the reply from `token-literal` events only. Tool calls never crossed windows,
    // so the floating chat showed a waiting bubble through every tool round.
    //
    // We fixed this by sending the whole reply after each change.
    const store = useContextBridgeStore()
    await store.initializeStreamView()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = { sessionId: 'session-1', turnId: 'turn-1', message: { role: 'user', content: 'weather?' }, contexts: {}, composedMessage: [] } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'weather?', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('', ['get_weather']), sessionId: 'session-1', context })

    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledWith(reply('', ['get_weather'])))
    await store.dispose()
  })

  it('sends each change of a local reply whole to the stream views', async () => {
    const outgoingStreamMessages = collectChannelMessages<ChatStreamEvent>(CHAT_STREAM_CHANNEL_NAME)
    const store = useContextBridgeStore()
    await store.initialize()
    const context = { sessionId: 'session-1', turnId: 'turn-1', message: { role: 'user', content: 'weather?' }, contexts: {}, composedMessage: [] } satisfies ChatStreamEventContext

    streamActiveTurns.value = [{ sessionId: 'session-1', turnId: 'turn-1', message: reply('') }]
    await chatOrchestratorMock.emitBeforeSendHooks('weather?', context)
    streamActiveTurns.value = [{ sessionId: 'session-1', turnId: 'turn-1', message: reply('', ['get_weather']) }]

    await vi.waitFor(() => expect(outgoingStreamMessages).toHaveLength(3))
    expect(outgoingStreamMessages.map(event => event.type)).toEqual(['before-send', 'assistant-progress', 'assistant-progress'])
    expect(outgoingStreamMessages[2]).toMatchObject({ sessionId: 'session-1', message: reply('', ['get_weather']) })
    await store.dispose()
  })

  it('routes remote stream cancellation to the renderer that produced the turn', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamPeer = createContextChannel()
    testChannels.push(streamPeer)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    await chatOrchestratorMock.emitBeforeSendHooks('ping', context)
    await streamPeer.emitStreamCancel({ sessionId: 'session-1', turnId: 'turn-1' })

    await vi.waitFor(() => {
      expect(chatOrchestratorMock.cancelTurn).toHaveBeenCalledWith({ sessionId: 'session-1', turnId: 'turn-1' })
    })
    await store.dispose()
  })

  it('broadcasts cancellation when the producing renderer stops its turn', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamPeer = createContextChannel()
    testChannels.push(streamPeer)
    const cancellations: Array<{ sessionId: string, turnId: string }> = []
    streamPeer.onStreamCancel((command) => {
      cancellations.push(command)
    })
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    await chatOrchestratorMock.emitBeforeSendHooks('ping', context)
    await store.cancelRemoteStream('session-1')

    await vi.waitFor(() => {
      expect(cancellations).toEqual([{ sessionId: 'session-1', turnId: 'turn-1' }])
    })
    expect(chatOrchestratorMock.cancelPendingSends).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('retires the producer correlation before cancellation settles', async () => {
    let resolveCancellation: (() => void) | undefined
    chatOrchestratorMock.cancelTurn.mockImplementation(() => new Promise<void>((resolve) => {
      resolveCancellation = resolve
    }))
    const store = useContextBridgeStore()
    await store.initialize()
    const streamPeer = createContextChannel()
    testChannels.push(streamPeer)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    await chatOrchestratorMock.emitBeforeSendHooks('ping', context)
    void streamPeer.emitStreamCancel({ sessionId: 'session-1', turnId: 'turn-1' })
    await vi.waitFor(() => expect(chatOrchestratorMock.cancelTurn).toHaveBeenCalledTimes(1))

    await streamPeer.emitStreamCancel({ sessionId: 'session-1', turnId: 'turn-1' })
    expect(chatOrchestratorMock.cancelTurn).toHaveBeenCalledTimes(1)

    resolveCancellation?.()
    await store.dispose()
  })

  it('clears a mirrored stream when another receiver cancels it', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamPeer = createContextChannel()
    testChannels.push(streamPeer)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    await streamPeer.emitStream({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    await streamPeer.emitStream({ type: 'assistant-progress', message: reply(''), sessionId: 'session-1', context })
    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledWith(reply('')))
    expect(store.isReceivingRemoteStream).toBe(true)

    await streamPeer.emitStreamCancel({ sessionId: 'session-1', turnId: 'turn-1' })

    await vi.waitFor(() => expect(store.isReceivingRemoteStream).toBe(false))
    expect(resetStreamMock).toHaveBeenCalledTimes(1)
    expect(chatOrchestratorMock.cancelPendingSends).not.toHaveBeenCalled()
    await store.dispose()
  })

  it('clears failed remote generation and rejects its late tokens', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const peer = createContextChannel()
    testChannels.push(peer)
    const context = { sessionId: 'session-1', turnId: 'failed', message: { role: 'user', content: 'ping' }, contexts: {}, composedMessage: [] } satisfies ChatStreamEventContext
    await peer.emitStream({ type: 'before-send', message: 'ping', sessionId: context.sessionId, context })
    await peer.emitStream({ type: 'assistant-progress', message: reply('partial'), sessionId: context.sessionId, context })
    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledWith(reply('partial')))
    await peer.emitStreamFailed(context)
    await vi.waitFor(() => expect(store.isReceivingRemoteStream).toBe(false))
    await peer.emitStream({ type: 'assistant-progress', message: reply('late'), sessionId: context.sessionId, context })
    await waitForBroadcastDelivery()
    expect(showStreamMock).not.toHaveBeenCalledWith(reply('late'))
    expect(resetStreamMock).toHaveBeenCalledOnce()
  })

  it('emits cancellation for the correlated remote turn', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamPeer = createContextChannel()
    testChannels.push(streamPeer)
    const cancellations: Array<{ sessionId: string, turnId: string }> = []
    streamPeer.onStreamCancel((command) => {
      cancellations.push(command)
    })
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    await streamPeer.emitStream({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    await streamPeer.emitStream({ type: 'assistant-progress', message: reply(''), sessionId: 'session-1', context })
    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledWith(reply('')))
    expect(store.isReceivingRemoteStream).toBe(true)

    await store.cancelRemoteStream('session-1')

    await vi.waitFor(() => {
      expect(cancellations).toEqual([{ sessionId: 'session-1', turnId: 'turn-1' }])
    })
    expect(store.isReceivingRemoteStream).toBe(false)
    expect(resetStreamMock).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('suppresses outbound broadcast while processing remote stream events', async () => {
    const outgoingStreamMessages = collectChannelMessages<{ sessionId: string }>(CHAT_STREAM_CHANNEL_NAME)
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)

    const context = {
      sessionId: 'remote-session',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    await chatOrchestratorMock.emitTokenSpecialHooks('manual-special', context)
    await vi.waitFor(() => {
      expect(outgoingStreamMessages).toHaveLength(1)
    })

    streamSender.postMessage({ type: 'token-special', special: 'remote-special', sessionId: 'remote-session', context })
    await waitForBroadcastDelivery()

    // The sender and local hook each publish once. Remote handling must not echo the sender.
    expect(outgoingStreamMessages.filter(message => message.sessionId === 'remote-session')).toHaveLength(2)

    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/1518#discussion_r3006929957
  // ROOT CAUSE:
  // Translation events bypassed the guards and echo suppression of literal events.
  // Both token types now use the same session, turn, generation, and completion checks.
  it('mirrors translation tokens once without forwarding them to speech (Issue #1518)', async () => {
    const translations = vi.fn()
    const literals = vi.fn()
    chatOrchestratorMock.onTokenTranslation(translations)
    chatOrchestratorMock.onTokenLiteral(literals)
    const outgoing = collectChannelMessages<ChatStreamEvent>(CHAT_STREAM_CHANNEL_NAME)
    const store = useContextBridgeStore()
    await store.initialize()
    const sender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-2',
      turnId: 'translated-turn',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    // The visible session differs from the producer. Translation follows the literal stream's ownership.
    await sender.postMessage({ type: 'before-send', message: 'ping', sessionId: context.sessionId, context })
    await sender.postMessage({ type: 'token-translation', literal: '你好', sessionId: context.sessionId, context })
    await vi.waitFor(() => expect(translations).toHaveBeenCalledOnce())
    await waitForBroadcastDelivery()

    expect(translations).toHaveBeenCalledWith('你好', context)
    expect(literals).not.toHaveBeenCalled()
    expect(outgoing.filter(event => event.type === 'token-translation')).toHaveLength(1)

    await chatOrchestratorMock.emitTokenTranslationHooks('本地', context)
    await vi.waitFor(() => expect(outgoing.filter(event => event.type === 'token-translation')).toHaveLength(2))
    expect(outgoing.at(-1)).toEqual({ type: 'token-translation', literal: '本地', sessionId: context.sessionId, context })
  })

  it.each(['wrong-session', 'wrong-turn', 'generation', 'completed', 'cancelled', 'failed'] as const)(
    'rejects translation tokens for a %s stream (Issue #1518)',
    async (state) => {
      const translations = vi.fn()
      chatOrchestratorMock.onTokenTranslation(translations)
      const store = useContextBridgeStore()
      await store.initialize()
      const sender = createContextChannel()
      testChannels.push(sender)
      const context = {
        sessionId: 'session-1',
        turnId: 'translated-turn',
        message: { role: 'user', content: 'ping' },
        contexts: {},
        composedMessage: [],
      } satisfies ChatStreamEventContext
      await sender.emitStream({ type: 'before-send', message: 'ping', sessionId: context.sessionId, context })
      await vi.waitFor(() => expect(store.isReceivingRemoteStream).toBe(true))

      if (state === 'generation')
        currentGeneration += 1
      if (state === 'completed')
        await sender.emitStream({ type: 'assistant-end', message: 'done', sessionId: context.sessionId, context })
      if (state === 'cancelled')
        await sender.emitStreamCancel(context)
      if (state === 'failed')
        await sender.emitStreamFailed(context)
      await waitForBroadcastDelivery()

      await sender.emitStream({
        type: 'token-translation',
        literal: 'stale translation',
        sessionId: state === 'wrong-session' ? 'session-2' : context.sessionId,
        context: state === 'wrong-turn' ? { ...context, turnId: 'previous-turn' } : context,
      })
      await waitForBroadcastDelivery()
      expect(translations).not.toHaveBeenCalled()
    },
  )

  it('labels outbound stream events with the session that owns the send', async () => {
    const outgoingStreamMessages = collectChannelMessages<{ sessionId: string }>(CHAT_STREAM_CHANNEL_NAME)
    const store = useContextBridgeStore()
    await store.initialize()
    // The context names its own session. Concurrent sends cannot borrow another send's owner.
    const context = {
      sessionId: 'session-a',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    chatOrchestratorMock.activeSendSessionId = 'session-c'
    activeSessionIdRef.value = 'session-b'
    await chatOrchestratorMock.emitTokenLiteralHooks('session A token', context)
    await vi.waitFor(() => expect(outgoingStreamMessages).toHaveLength(1))

    expect(outgoingStreamMessages[0]?.sessionId).toBe('session-a')
    await store.dispose()
  })

  it('clears remote stream visibility when an end hook rejects', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext
    chatOrchestratorMock.onStreamEnd(async () => {
      throw new Error('end hook failed')
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    streamSender.postMessage({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply(''), sessionId: 'session-1', context })
    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledWith(reply('')))
    streamSender.postMessage({ type: 'stream-end', sessionId: 'session-1', context })
    await vi.waitFor(() => expect(store.isReceivingRemoteStream).toBe(false))

    expect(resetStreamMock).toHaveBeenCalledTimes(1)
    await store.dispose()
  })

  it('ignores stream events that do not match the active remote session', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    await vi.waitFor(() => expect(store.isReceivingRemoteStream).toBe(true))
    streamSender.postMessage({ type: 'assistant-progress', message: reply('foreign reply'), sessionId: 'session-2', context })
    streamSender.postMessage({ type: 'stream-end', sessionId: 'session-2', context })
    await waitForBroadcastDelivery()

    expect(showStreamMock).not.toHaveBeenCalled()
    expect(store.isReceivingRemoteStream).toBe(true)
    streamSender.postMessage({ type: 'assistant-end', message: 'done', sessionId: 'session-1', context })
    await vi.waitFor(() => expect(store.isReceivingRemoteStream).toBe(false))
    await store.dispose()
  })

  it('does not replace the foreground stream for an inactive remote session', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-2',
      turnId: 'turn-2',
      message: { role: 'user', content: 'background ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'background ping', sessionId: 'session-2', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('background reply'), sessionId: 'session-2', context })
    await waitForBroadcastDelivery()
    expect(showStreamMock).not.toHaveBeenCalled()
    expect(store.isReceivingRemoteStream).toBe(false)

    streamSender.postMessage({ type: 'stream-end', sessionId: 'session-2', context })
    await waitForBroadcastDelivery()
    expect(resetStreamMock).not.toHaveBeenCalled()
    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3755585351
  it('shows the whole remote reply after a mid-stream session switch for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // The bridge discarded literals while their session was not selected.
    // Selecting that session during the stream showed only later literals.
    // Each event now carries the whole reply, so the switch shows the latest one.
    activeSessionIdRef.value = 'session-2'
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-1',
      turnId: 'turn-3',
      message: { role: 'user', content: 'background ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'background ping', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('first half '), sessionId: 'session-1', context })
    await waitForBroadcastDelivery()
    expect(showStreamMock).not.toHaveBeenCalled()

    activeSessionIdRef.value = 'session-1'
    await vi.waitFor(() => expect(showStreamMock).toHaveBeenCalledWith(reply('first half ')))
    streamSender.postMessage({ type: 'assistant-progress', message: reply('first half second half'), sessionId: 'session-1', context })

    await vi.waitFor(() => expect(showStreamMock).toHaveBeenLastCalledWith(reply('first half second half')))

    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3755711154
  it('reloads a completed remote stream when its Pocket session becomes active for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // A plain-Pinia Pocket tab discarded a completed background stream.
    // Its loaded-session cache then prevented a later IndexedDB refresh.
    activeSessionIdRef.value = 'session-1'
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-2',
      turnId: 'turn-4',
      message: { role: 'user', content: 'background ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'background ping', sessionId: 'session-2', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('complete answer'), sessionId: 'session-2', context })
    streamSender.postMessage({ type: 'stream-end', sessionId: 'session-2', context })
    streamSender.postMessage({ type: 'assistant-end', message: 'complete answer', sessionId: 'session-2', context })
    await waitForBroadcastDelivery()

    expect(refreshSessionMock).not.toHaveBeenCalled()
    expect(resetStreamMock).not.toHaveBeenCalled()

    activeSessionIdRef.value = 'session-2'
    await vi.waitFor(() => expect(refreshSessionMock).toHaveBeenCalledWith('session-2'))
    await vi.waitFor(() => expect(resetStreamMock).toHaveBeenCalledTimes(1))
    expect(showStreamMock).toHaveBeenCalledWith(reply('complete answer'))
    expect(store.isReceivingRemoteStream).toBe(false)

    await store.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/2741#discussion_r4170050033
  it('reports no live remote activity after a background response completes', async () => {
    // ROOT CAUSE:
    //
    // `assistant-end` marks a background remote guard completed and keeps it for
    // the later refresh. `remoteStreamSessionId` then names a finished response.
    //
    // After: `liveRemoteStreamSessionId` publishes the guard only while it is not
    // completed, and has no value after `assistant-end`.
    activeSessionIdRef.value = 'session-1'
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)
    const context = {
      sessionId: 'session-2',
      turnId: 'turn-5',
      message: { role: 'user', content: 'background ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'background ping', sessionId: 'session-2', context })
    await vi.waitFor(() => expect(store.liveRemoteStreamSessionId).toBe('session-2'))
    // Each session keeps its own remote stream. The retained id names only the visible session's stream.
    expect(store.remoteStreamSessionId).toBeUndefined()

    streamSender.postMessage({ type: 'assistant-end', message: 'complete answer', sessionId: 'session-2', context })
    await waitForBroadcastDelivery()

    expect(store.liveRemoteStreamSessionId).toBeUndefined()

    await store.dispose()
  })

  it('ignores remote replies and end events when generation guard is stale', async () => {
    const store = useContextBridgeStore()
    await store.initialize()
    const streamSender = createTestChannel(CHAT_STREAM_CHANNEL_NAME)

    const context = {
      sessionId: 'session-1',
      turnId: 'turn-1',
      message: { role: 'user', content: 'ping' },
      contexts: {},
      composedMessage: [],
    } satisfies ChatStreamEventContext

    streamSender.postMessage({ type: 'before-send', message: 'ping', sessionId: 'session-1', context })
    streamSender.postMessage({ type: 'assistant-progress', message: reply('fresh'), sessionId: 'session-1', context })
    await vi.waitFor(() => {
      expect(showStreamMock).toHaveBeenCalledWith(reply('fresh'))
    })

    currentGeneration = 8
    streamSender.postMessage({ type: 'assistant-progress', message: reply('stale'), sessionId: 'session-1', context })
    await waitForBroadcastDelivery()

    streamSender.postMessage({ type: 'stream-end', sessionId: 'session-1', context })
    await waitForBroadcastDelivery()

    expect(showStreamMock).not.toHaveBeenCalledWith(reply('stale'))
    expect(finalizeStreamMock).not.toHaveBeenCalled()
    expect(chatOrchestratorMock.sending).toBe(false)
    expect(store.isReceivingRemoteStream).toBe(false)

    await store.dispose()
  })
})
