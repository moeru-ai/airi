import type { ChatHistoryItem } from '../types/chat'
import type { AiriCard } from './modules'

import { defineInvokeHandler } from '@moeru/eventa'
import { createTestingPinia } from '@pinia/testing'
import { setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isProxy } from 'vue'

import { getSpeechBusContext, voiceGetTurns, voiceInterrupt, voiceSpeechCommand } from '../services/speech/bus'
import { SpeechClient } from '../services/speech/speech-client'
import { setCharacterLlmMarkerParserFactoryForTest, useCharacterStore } from './character'
import { useChatSessionStore } from './chat/session-store'
import { useAiriCardStore } from './modules'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}))

const writeLiteralSpy = vi.fn()
const openCommandSpy = vi.fn()
const endSpy = vi.fn()
const finishSpy = vi.fn()
const parserConsumeSpy = vi.fn()
const parserEndSpy = vi.fn()
let stopHost: (() => void) | undefined

afterEach(() => stopHost?.())

describe('store character', () => {
  beforeEach(() => {
    const pinia = createTestingPinia({ createSpy: vi.fn, stubActions: false })
    setActivePinia(pinia)

    setCharacterLlmMarkerParserFactoryForTest(options => ({
      async consume(textPart: string) {
        parserConsumeSpy(textPart)
        if (textPart)
          await options.onLiteral?.(textPart)
      },
      // This parser emits each part at once, so it holds nothing back.
      async flush() {},
      async end() {
        parserEndSpy()
      },
    }))

    writeLiteralSpy.mockClear()
    openCommandSpy.mockClear()
    endSpy.mockClear()
    parserConsumeSpy.mockClear()
    parserEndSpy.mockClear()

    useChatSessionStore(pinia).activeSessionId = 'session-1'
    const stopSpeech = defineInvokeHandler(getSpeechBusContext(), voiceSpeechCommand, (command) => {
      if (command.type === 'open')
        openCommandSpy(command)
      if (command.type === 'text')
        writeLiteralSpy(command.value)
      if (command.type === 'end')
        endSpy()
      if (command.type === 'finish')
        finishSpy()
      return { status: 'accepted' }
    })
    const stopTurns = defineInvokeHandler(getSpeechBusContext(), voiceGetTurns, () => [])
    const stopInterrupt = defineInvokeHandler(getSpeechBusContext(), voiceInterrupt, () => ({ status: 'recorded' }))
    stopHost = () => {
      stopSpeech()
      stopTurns()
      stopInterrupt()
    }

    const airiCardStore = useAiriCardStore(pinia)
    // @ts-expect-error - testing purpose
    airiCardStore.systemPrompt = 'You are a brave adventurer in Minecraft.'
    // @ts-expect-error - testing purpose
    airiCardStore.activeCard = {
      name: 'Hero',
      version: '1.0',
      extensions: {
        airi: {
          avatarModels: [],
          agents: {},
          modules: {
            consciousness: {
              provider: 'mock-provider',
              model: 'mock-model',
            },
            vision: {
              provider: 'mock-vision-provider',
              model: 'mock-vision-model',
            },
            speech: {
              provider: 'mock-speech-provider',
              model: 'mock-speech-model',
              voice_id: 'alloy',
            },
          },
        },
      },
    } satisfies AiriCard
  })

  it('exposes name and system prompt from the active card', () => {
    const store = useCharacterStore()

    expect(store.name).toBe('Hero')
    expect(store.systemPrompt).toBe('You are a brave adventurer in Minecraft.')
  })

  it('records reactions and trims to the max size', () => {
    const store = useCharacterStore()

    for (let index = 0; index < 201; index += 1) {
      store.recordSparkNotifyReaction('spark-event', `message-${index}`)
    }

    expect(store.reactions).toHaveLength(200)
    expect(store.reactions[0]?.message).toBe('message-1')
    expect(store.reactions[199]?.message).toBe('message-200')
  })

  it('records streamed reactions when the stream ends', async () => {
    const store = useCharacterStore()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(123456)

    store.onSparkNotifyReactionStreamEvent('spark-1', 'Hello')
    store.onSparkNotifyReactionStreamEvent('spark-1', ' world')
    store.onSparkNotifyReactionStreamEnd('spark-1', 'Hello world')

    expect(store.reactions).toHaveLength(1)
    expect(store.reactions[0]?.message).toBe('Hello world')
    expect(store.reactions[0]?.sourceEventId).toBe('spark-1')
    expect(store.reactions[0]?.createdAt).toBe(123456)

    await vi.waitFor(() => {
      expect(parserConsumeSpy).toHaveBeenCalled()
      expect(parserEndSpy).toHaveBeenCalled()
      expect(writeLiteralSpy).toHaveBeenCalledWith('Hello')
      expect(writeLiteralSpy).toHaveBeenCalledWith(' world')
      expect(finishSpy).toHaveBeenCalled()
      expect(endSpy).toHaveBeenCalled()
    })

    nowSpy.mockRestore()
  })

  it('ignores stream end when no streaming reaction exists', () => {
    const store = useCharacterStore()

    store.onSparkNotifyReactionStreamEnd('missing', 'Ignored')

    expect(store.reactions).toHaveLength(0)
  })

  it('replays speech text by emitting speech output', async () => {
    const store = useCharacterStore()

    await store.replaySpeech('Say this again.')

    await vi.waitFor(() => {
      expect(parserConsumeSpy).toHaveBeenCalledWith('Say this again.')
      expect(parserEndSpy).toHaveBeenCalled()
      expect(writeLiteralSpy).toHaveBeenCalledWith('Say this again.')
      expect(endSpy).toHaveBeenCalled()
    })
  })

  it('replays last speech from session assistant messages', async () => {
    const store = useCharacterStore()
    const sessionStore = useChatSessionStore()
    const userMessage: ChatHistoryItem = {
      id: 'msg-user-1',
      role: 'user',
      content: 'Hi',
      createdAt: 1,
    }
    const assistantMessage: ChatHistoryItem = {
      id: 'msg-assistant-1',
      role: 'assistant',
      content: 'Hello there!',
      createdAt: 2,
      slices: [],
      tool_results: [],
    }
    sessionStore.messages = [userMessage, assistantMessage]

    const replayed = await store.replayLastSpeech()
    expect(replayed).toBe(true)

    await vi.waitFor(() => {
      expect(parserConsumeSpy).toHaveBeenCalledWith('Hello there!')
      expect(writeLiteralSpy).toHaveBeenCalledWith('Hello there!')
      expect(openCommandSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'open', recorded: false }))
    })
  })

  it('supersedes an earlier pending replay when a newer replay starts', async () => {
    const store = useCharacterStore()

    stopHost?.()
    let resolveFirstInterrupt!: () => void
    const firstInterruptGate = new Promise<void>((resolve) => {
      resolveFirstInterrupt = resolve
    })
    let interruptCallCount = 0

    const stopSpeech = defineInvokeHandler(getSpeechBusContext(), voiceSpeechCommand, (command) => {
      if (command.type === 'text')
        writeLiteralSpy(command.value)
      return { status: 'accepted' }
    })
    const stopTurns = defineInvokeHandler(getSpeechBusContext(), voiceGetTurns, () => {
      return interruptCallCount === 0 ? [{ sessionId: 'session-1', turnId: 'turn-active' }] : []
    })
    const stopInterrupt = defineInvokeHandler(getSpeechBusContext(), voiceInterrupt, async () => {
      interruptCallCount += 1
      await firstInterruptGate
      return { status: 'recorded' }
    })
    stopHost = () => {
      stopSpeech()
      stopTurns()
      stopInterrupt()
    }

    const firstReplay = store.replaySpeech('First reply', 'session-1')
    const secondReplay = store.replaySpeech('Second reply', 'session-1')

    await vi.waitFor(() => {
      expect(writeLiteralSpy).toHaveBeenCalledWith('Second reply')
    })

    resolveFirstInterrupt()
    await Promise.all([firstReplay, secondReplay])

    expect(writeLiteralSpy).not.toHaveBeenCalledWith('First reply')
    expect(writeLiteralSpy).toHaveBeenCalledTimes(1)
  })

  it('cancels pending replay when a newer chat turn starts during interruptVoice', async () => {
    const store = useCharacterStore()

    stopHost?.()
    let turnsPhase: 'initial' | 'new-turn' = 'initial'
    let resolveInterrupt!: () => void
    const interruptGate = new Promise<void>((resolve) => {
      resolveInterrupt = resolve
    })

    const stopSpeech = defineInvokeHandler(getSpeechBusContext(), voiceSpeechCommand, (command) => {
      if (command.type === 'text')
        writeLiteralSpy(command.value)
      return { status: 'accepted' }
    })
    const stopTurns = defineInvokeHandler(getSpeechBusContext(), voiceGetTurns, () => {
      return turnsPhase === 'initial'
        ? [{ sessionId: 'session-1', turnId: 'turn-old' }]
        : [{ sessionId: 'session-1', turnId: 'turn-new-chat' }]
    })
    const stopInterrupt = defineInvokeHandler(getSpeechBusContext(), voiceInterrupt, async () => {
      turnsPhase = 'new-turn'
      await interruptGate
      return { status: 'recorded' }
    })
    stopHost = () => {
      stopSpeech()
      stopTurns()
      stopInterrupt()
    }

    const pendingReplay = store.replaySpeech('Stale replay', 'session-1')
    resolveInterrupt()
    await pendingReplay

    expect(writeLiteralSpy).not.toHaveBeenCalled()
  })

  it('returns false when replayLastSpeech finds no assistant message', async () => {
    const store = useCharacterStore()
    const sessionStore = useChatSessionStore()
    const userMessage: ChatHistoryItem = {
      id: 'msg-user-1',
      role: 'user',
      content: 'Hello',
      createdAt: 1,
    }
    sessionStore.messages = [userMessage]

    const replayed = await store.replayLastSpeech()
    expect(replayed).toBe(false)
  })

  it('keeps the notification speech client out of the reactive graph', async () => {
    // The speech bus posts its commands over BroadcastChannel, and structured clone
    // rejects a Vue proxy at any depth. A proxied client silently loses the spoken
    // line with `DataCloneError`, which is why spark reactions had no audio.
    const store = useCharacterStore()
    const endSpyOnPrototype = vi.spyOn(SpeechClient.prototype, 'end')

    try {
      store.onSparkNotifyReactionStreamEvent('spark-proxy', 'Hello')
      store.onSparkNotifyReactionStreamEnd('spark-proxy', 'Hello')

      await vi.waitFor(() => expect(endSpyOnPrototype).toHaveBeenCalled())

      const receiver = endSpyOnPrototype.mock.instances[0] as SpeechClient
      expect(isProxy(receiver)).toBe(false)
      // `identity` is private on SpeechClient, so read the own property directly
      // instead of reaching for a chained type assertion.
      const identity = Reflect.get(receiver, 'identity') as { turn: object }
      expect(isProxy(identity.turn)).toBe(false)
      // This is the exact shape SpeechClient.send() posts.
      expect(() => structuredClone({ ...identity, type: 'end' })).not.toThrow()
    }
    finally {
      endSpyOnPrototype.mockRestore()
    }
  })

  it('clears reactions', () => {
    const store = useCharacterStore()

    store.recordSparkNotifyReaction('spark-event', 'Hello')
    store.recordSparkNotifyReaction('spark-event', 'World')
    store.clearReactions()

    expect(store.reactions).toHaveLength(0)
  })
})
