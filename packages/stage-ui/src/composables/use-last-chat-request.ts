import type { ChatContextComposition } from '../database/repos/chat-sessions.repo'
import type { PromptProjectionRequest, RequestComposition } from '../stores/devtools/context-prompt-projection'

import { continuationSource } from '@proj-airi/core-agent'
import { storeToRefs } from 'pinia'
import { computed, shallowRef, watch } from 'vue'

import { chatSessionsRepo } from '../database/repos/chat-sessions.repo'
import { useChatSessionStore } from '../stores/chat/session-store'
import { useContextPromptProjectionStore } from '../stores/devtools/context-prompt-projection'
import { useConsciousnessStore } from '../stores/modules/consciousness'
import { useProviderConfigStore } from '../stores/providers/config'
import { useProviderStore } from '../stores/providers/provider'

/** One model request with its size. */
export interface LastChatRequest extends Partial<Pick<PromptProjectionRequest, 'model' | 'providerId' | 'endpoint' | 'contextWindowTokens'>>, Partial<RequestComposition> {
  /** The input tokens that the provider reported. Absent while the request runs, and for a provider that reports none. */
  reportedInputTokens?: number
}

/**
 * The last model request of the chat that this window shows.
 *
 * The live projection has only the last request of the app, and a restart clears it. For any other chat, the stored
 * replies give the model and the reported tokens, and the composition that this device stored gives the breakdown. A
 * reply that another device or an older version made has no composition.
 *
 * A request without a context window takes it from the model list of its provider, and loads that list. Without a
 * window in the list, or with a provider that uses another endpoint now, the window stays absent.
 */
export function useLastChatRequest() {
  const consciousnessStore = useConsciousnessStore()
  const providerStore = useProviderStore()
  const providerConfigStore = useProviderConfigStore()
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

  const request = computed<LastChatRequest | undefined>(() => {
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
      const source = round.continuation && continuationSource(round.continuation.scope)
      return {
        model: round.modelCall?.model,
        // A reply without the field names its provider only in the scope of its continuation.
        providerId: round.modelCall?.providerId ?? source?.providerId,
        endpoint: source?.baseURL,
        contextWindowTokens: round.modelCall?.contextWindowTokens,
        breakdown: stored?.breakdown,
        measuredUsage: stored?.measuredUsage,
        reportedInputTokens: round.modelCall?.usage?.inputTokens,
      }
    }
    return undefined
  })

  async function usesEndpoint(providerId: string, model: string, endpoint: string) {
    try {
      const provider = await consciousnessStore.getChatProviderInstance(providerId, model)
      return String(provider.generation(model).config.baseURL) === endpoint
    }
    catch {
      // The provider of an old reply can be gone or have no credentials now. Its list then tells nothing about the reply.
      return false
    }
  }

  /** The provider whose model list describes the model of the request. The list gives the window that the request lacks. */
  const listingProviderId = shallowRef<string>()
  watch([
    () => request.value?.contextWindowTokens ? undefined : request.value?.providerId,
    () => request.value?.model,
    () => request.value?.endpoint,
    () => request.value?.providerId && providerConfigStore.getProviderConfig(request.value.providerId)?.baseUrl,
  ], async ([providerId, model, endpoint], _previous, onCleanup) => {
    let isCurrent = true
    onCleanup(() => isCurrent = false)
    listingProviderId.value = undefined
    if (!providerId || !model || !endpoint)
      return
    // A provider keeps its ID when its address changes, and a model of the same name can have another window there.
    if (!await usesEndpoint(providerId, model, endpoint) || !isCurrent)
      return
    listingProviderId.value = providerId
    void consciousnessStore.getModelsForProvider(providerId)
  }, { immediate: true })

  return computed<LastChatRequest | undefined>(() => {
    // Until the list of the current address is ready, the panel shows the token count only.
    const listed = listingProviderId.value && providerStore.modelListStatus(listingProviderId.value) === 'ready'
      ? providerStore.getModelsForProvider(listingProviderId.value).find(model => model.id === request.value?.model)
      : undefined
    return request.value && listed ? { ...request.value, contextWindowTokens: listed.contextLength } : request.value
  })
}
