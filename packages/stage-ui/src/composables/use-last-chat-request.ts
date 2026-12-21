import type { ChatContextComposition } from '../database/repos/chat-sessions.repo'
import type { PromptProjectionRequest, RequestComposition } from '../stores/devtools/context-prompt-projection'

import { continuationProviderId } from '@proj-airi/core-agent'
import { storeToRefs } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { chatSessionsRepo } from '../database/repos/chat-sessions.repo'
import { useChatSessionStore } from '../stores/chat/session-store'
import { useContextPromptProjectionStore } from '../stores/devtools/context-prompt-projection'

/** One model request with its size. */
export interface LastChatRequest extends Partial<Pick<PromptProjectionRequest, 'model' | 'providerId' | 'contextWindowTokens'>>, Partial<RequestComposition> {
  /** The input tokens that the provider reported. Absent while the request runs, and for a provider that reports none. */
  reportedInputTokens?: number
}

/**
 * The last model request of the chat that this window shows.
 *
 * The live projection has only the last request of the app, and a restart clears it. For any other chat, the stored
 * replies give the model and the reported tokens, and the composition that this device stored gives the breakdown. A
 * reply that another device or an older version made has no composition.
 */
export function useLastChatRequest() {
  const { lastPromptProjection } = storeToRefs(useContextPromptProjectionStore())
  const { activeSessionId, messages } = storeToRefs(useChatSessionStore())

  const projection = computed(() => {
    const current = lastPromptProjection.value
    if (!current?.providerCaptured || current.sessionId !== activeSessionId.value)
      return undefined
    return current
  })

  const lastRoundId = computed(() => {
    const reply = messages.value.findLast(message => message.role === 'assistant' && message.generationTranscript?.rounds.length)
    return reply?.role === 'assistant' ? reply.generationTranscript?.rounds.at(-1)?.id : undefined
  })
  const composition = shallowRef<ChatContextComposition>()
  watch([activeSessionId, lastRoundId, () => !!projection.value], async ([sessionId, , isLive], _previous, onCleanup) => {
    let isCurrent = true
    onCleanup(() => isCurrent = false)
    // The composition of the chat before must not show while the one of this chat loads.
    composition.value = undefined
    if (isLive || !sessionId)
      return
    const stored = await chatSessionsRepo.getContextComposition(sessionId)
    if (isCurrent)
      composition.value = stored ?? undefined
  }, { immediate: true })

  return computed<LastChatRequest | undefined>(() => {
    if (projection.value) {
      const { request, breakdown, measuredUsage, reportedUsage } = projection.value
      return { ...request, breakdown, measuredUsage, reportedInputTokens: reportedUsage?.inputTokens }
    }

    for (const message of messages.value.toReversed()) {
      if (message.role !== 'assistant')
        continue
      // A round without reported tokens has something to show only with its composition.
      const round = message.generationTranscript?.rounds.findLast(({ id, modelCall }) => modelCall?.usage || id === composition.value?.roundId)
      if (!round)
        continue
      const stored = round.id === composition.value?.roundId ? composition.value : undefined
      return {
        model: round.modelCall?.model,
        // A reply without the field names its provider only in the scope of its continuation.
        providerId: round.modelCall?.providerId ?? (round.continuation && continuationProviderId(round.continuation.scope)),
        contextWindowTokens: round.modelCall?.contextWindowTokens,
        breakdown: stored?.breakdown,
        measuredUsage: stored?.measuredUsage,
        reportedInputTokens: round.modelCall?.usage?.inputTokens,
      }
    }
    return undefined
  })
}
