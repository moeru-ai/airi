import type { SpeechClient } from '../../services/speech/speech-client'

import { defineInvoke } from '@moeru/eventa'
import { nanoid } from 'nanoid'
import { defineStore, storeToRefs } from 'pinia'
import { computed, reactive, ref } from 'vue'

import { getChatHistoryItemCopyText } from '../../components/scenarios/chat/utils'
import { useLlmmarkerParser } from '../../composables/llm-marker-parser'
import { getSpeechBusContext, voiceGetTurns, voiceInterrupt } from '../../services/speech/bus'
import { SpeechClient as Speech } from '../../services/speech/speech-client'
import { useChatSessionStore } from '../chat/session-store'
import { useAiriCardStore } from '../modules'

export * from './avatar-touch'
export * from './notebook'
export * from './orchestrator'
export * from './runtime-config'
export * from './window-character'

export interface CharacterSparkNotifyReaction {
  id: string
  message: string
  createdAt: number
  sourceEventId?: string
  metadata?: Record<string, unknown>
}

interface StreamingReactionState {
  reaction: CharacterSparkNotifyReaction
  speech: SpeechClient
  parser: ReturnType<ParserFactory>
}

const MAX_REACTIONS = 200
type ParserFactory = typeof useLlmmarkerParser
let parserFactory: ParserFactory = useLlmmarkerParser

export function setCharacterLlmMarkerParserFactoryForTest(factory: ParserFactory | null) {
  parserFactory = factory ?? useLlmmarkerParser
}

export const useCharacterStore = defineStore('character', () => {
  const { activeCard, systemPrompt } = storeToRefs(useAiriCardStore())

  const name = computed(() => activeCard.value?.name ?? '')

  const reactions = ref<CharacterSparkNotifyReaction[]>([])
  const streamingReactions = ref<Map<string, StreamingReactionState>>(new Map())
  const sessions = useChatSessionStore()

  async function emitTextOutput(text: string, options?: { sessionId?: string, recorded?: boolean }) {
    const speech = new Speech({ sessionId: options?.sessionId ?? sessions.activeSessionId, turnId: nanoid() }, 'read-aloud', { recorded: options?.recorded })

    const parser = parserFactory({
      onLiteral: async (literal) => {
        if (literal)
          await speech.write(literal)
      },
      onSpecial: async (special) => {
        if (special)
          await speech.special(special)
      },
    })

    await parser.consume(text)
    await parser.end()

    await speech.end()
    void speech.finish().catch(error => console.error('Speech output failed', error))
  }

  function onSparkNotifyReactionStreamEvent(sparkEventId: string, chunk: string, options?: { metadata?: Record<string, unknown>, sessionId?: string }) {
    if (!streamingReactions.value.has(sparkEventId)) {
      const newReaction = reactive({
        id: nanoid(),
        message: '',
        createdAt: Date.now(),
        sourceEventId: sparkEventId,
        metadata: options?.metadata,
      }) satisfies CharacterSparkNotifyReaction

      const speech = new Speech({ sessionId: options?.sessionId ?? sessions.activeSessionId, turnId: `spark:${sparkEventId}` }, 'notification')

      const parser = parserFactory({
        onLiteral: async (literal) => {
          if (literal)
            await speech.write(literal)
        },
        onSpecial: async (special) => {
          if (special)
            await speech.special(special)
        },
      })

      streamingReactions.value.set(sparkEventId, { reaction: newReaction, speech, parser })
    }

    const state = streamingReactions.value.get(sparkEventId)!
    state.reaction.message += chunk
    void state.parser.consume(chunk)
  }

  function onSparkNotifyReactionStreamEnd(sparkEventId: string, fullText: string, options?: { metadata?: Record<string, unknown> }) {
    const state = streamingReactions.value.get(sparkEventId)
    if (!state)
      return

    state.reaction.message = fullText
    recordSparkNotifyReaction(sparkEventId, fullText, { metadata: options?.metadata })

    void state.parser.end().then(async () => {
      await state.speech.end()
      streamingReactions.value.delete(sparkEventId)
      await state.speech.finish()
    }).catch(error => console.error('Notification speech failed', error))
  }

  function recordSparkNotifyReaction(sparkEventId: string, message: string, options?: { metadata?: Record<string, unknown> }) {
    const newReaction = {
      id: nanoid(),
      message,
      createdAt: Date.now(),
      sourceEventId: sparkEventId,
      metadata: options?.metadata,
    } satisfies CharacterSparkNotifyReaction

    reactions.value.push(newReaction)

    if (reactions.value.length > MAX_REACTIONS) {
      reactions.value.splice(0, reactions.value.length - MAX_REACTIONS)
    }
  }

  const interruptVoice = defineInvoke(getSpeechBusContext(), voiceInterrupt)
  const getTurns = defineInvoke(getSpeechBusContext(), voiceGetTurns)
  let replayRequestGeneration = 0

  async function replaySpeech(text: string, targetSessionId = sessions.activeSessionId) {
    if (!text.trim() || !targetSessionId)
      return

    const generation = ++replayRequestGeneration
    const replaySessionId = targetSessionId

    try {
      const activeTurns = await getTurns(undefined, { signal: AbortSignal.timeout(200) })
      const turnsToInterrupt = activeTurns?.filter(turn => turn.sessionId === replaySessionId)
      if (turnsToInterrupt && turnsToInterrupt.length > 0)
        await interruptVoice({ turns: turnsToInterrupt, cause: 'replay' }, { signal: AbortSignal.timeout(500) })
    }
    catch {
      // Proceed even if voice host is detached or response times out
    }

    if (generation !== replayRequestGeneration)
      return

    await emitTextOutput(text, { sessionId: replaySessionId, recorded: false })
  }

  async function replayLastSpeech(): Promise<boolean> {
    const targetSessionId = sessions.activeSessionId
    if (!targetSessionId)
      return false

    const lastAssistant = [...sessions.messages].reverse().find(m => m.role === 'assistant')
    if (!lastAssistant)
      return false

    const text = getChatHistoryItemCopyText(lastAssistant)

    if (!text.trim())
      return false

    await replaySpeech(text, targetSessionId)
    return true
  }

  function clearReactions() {
    reactions.value = []
  }

  return {
    name,
    reactions,
    systemPrompt,

    recordSparkNotifyReaction,
    onSparkNotifyReactionStreamEvent,
    onSparkNotifyReactionStreamEnd,
    clearReactions,

    emitTextOutput,
    replaySpeech,
    replayLastSpeech,
  }
})
