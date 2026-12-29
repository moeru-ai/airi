import type { SpeechClient } from '../../services/speech/speech-client'

import { defineInvoke } from '@moeru/eventa'
import { nanoid } from 'nanoid'
import { defineStore, storeToRefs } from 'pinia'
import { computed, markRaw, reactive, ref } from 'vue'

import { getChatHistoryItemCopyText } from '../../components/scenarios/chat/utils'
import { useLlmmarkerParser } from '../../composables/llm-marker-parser'
import { getSpeechBusContext, voiceGetTurns, voiceInterrupt } from '../../services/speech/bus'
import { SpeechClient as Speech } from '../../services/speech/speech-client'
import { useChatSessionStore } from '../chat/session-store'
import { useAiriCardStore } from '../modules'
import { useSpeechStore } from '../modules/speech'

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

/**
 * Returns the text of a reaction without its markers, as speech reads it.
 * The marker parser also drops escaped markers and a marker that the model left unfinished.
 */
async function spokenTextOf(fullText: string) {
  let text = ''
  const parser = useLlmmarkerParser({
    onLiteral: (literal) => {
      text += literal
    },
  })
  await parser.consume(fullText)
  await parser.end()
  return text.trim()
}

export const useCharacterStore = defineStore('character', () => {
  const { activeCard, activeCardId, systemPrompt } = storeToRefs(useAiriCardStore())

  const name = computed(() => activeCard.value?.name ?? '')

  const reactions = ref<CharacterSparkNotifyReaction[]>([])
  const streamingReactions = ref<Map<string, StreamingReactionState>>(new Map())
  const sessions = useChatSessionStore()
  const speechStore = useSpeechStore()

  async function emitTextOutput(text: string, options?: { sessionId?: string, recorded?: boolean, segments?: string[] }) {
    const speech = new Speech({ sessionId: options?.sessionId ?? sessions.activeSessionId, turnId: nanoid() }, 'read-aloud', { recorded: options?.recorded })

    if (options?.segments && options.segments.length > 0) {
      for (const segment of options.segments) {
        if (!segment)
          continue
        await speech.write(segment)
        await speech.flush()
      }
    }
    else {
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
    }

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

      // The speech client and parser are transport objects, not UI state. A deep
      // reactive wrapper proxies them, and the speech bus cannot structured-clone
      // a proxied `turn`, so `end`/`finish` throws DataCloneError and stays silent.
      streamingReactions.value.set(sparkEventId, { reaction: newReaction, speech: markRaw(speech), parser: markRaw(parser) })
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
    void storeSparkNotifyReactionInChat(sparkEventId, fullText)
      .catch(error => console.error('Failed to store a spark notify reaction in chat', error))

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
    let interruptedTurnIds = new Set<string>()

    try {
      const activeTurns = await getTurns(undefined, { signal: AbortSignal.timeout(200) })
      const turnsToInterrupt = activeTurns?.filter(turn => turn.sessionId === replaySessionId)
      if (turnsToInterrupt && turnsToInterrupt.length > 0) {
        interruptedTurnIds = new Set(turnsToInterrupt.map(turn => turn.turnId))
        await interruptVoice({ turns: turnsToInterrupt, cause: 'replay' }, { signal: AbortSignal.timeout(500) })
      }

      if (generation !== replayRequestGeneration)
        return

      if (interruptedTurnIds.size > 0) {
        const currentTurns = await getTurns(undefined, { signal: AbortSignal.timeout(200) })
        if (currentTurns?.some(turn => turn.sessionId === replaySessionId && !interruptedTurnIds.has(turn.turnId)))
          return
      }
    }
    catch {
      // Proceed even if voice host is detached or response times out
    }

    if (generation !== replayRequestGeneration)
      return

    const segments = speechStore.resolveReplaySegments(text)
    await emitTextOutput(text, { sessionId: replaySessionId, recorded: false, segments })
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

  /**
   * Stores a spoken spark notify reaction in the current chat session of the active character.
   * The chat then shows the reaction, and later turns send it to the model.
   * The reaction is stored as a proactive message, so it stays local and never syncs to the cloud.
   */
  async function storeSparkNotifyReactionInChat(sparkEventId: string, fullText: string) {
    const characterId = activeCardId.value
    if (!characterId)
      return
    const text = await spokenTextOf(fullText)
    if (!text)
      return

    // Notifications can run in a window other than the chat window.
    // The selected session of this window can be old, so use the current session of the character.
    const sessionId = await sessions.ensureCharacterSession(characterId)

    const now = Date.now()
    await sessions.storeMessage(sessionId, {
      id: nanoid(),
      role: 'assistant',
      content: text,
      slices: [{ type: 'text', text }],
      tool_results: [],
      proactive: { turnId: `spark:${sparkEventId}`, source: 'spark:notify' },
      createdAt: now,
      completedAt: now,
    })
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
