import type { GenerateText } from '@proj-airi/agents'
import type { StreamOptions } from '@proj-airi/core-agent'
import type { GenerationRequest } from '@proj-airi/provider-inference'

import { useLLM } from '../stores/ai/chat-llm/llm'
import { useProviderStore } from '../stores/providers/provider'

export interface TextGenerationRouteGuard {
  contextDispatch: NonNullable<StreamOptions['contextDispatch']>
  assertProvider: (route: { providerId?: string, request: GenerationRequest }) => Promise<void>
}

/**
 * Sends one conversation to a chat model for a task beside the chat, for example a voice end judgement or a tool card.
 *
 * Returns:
 * - `generateText`, which sends a conversation through the LLM store with reasoning off. A request gets only the tools
 *   that the task passes, never the tools of the chat. The store remembers provider compatibility.
 */
export function useTextGeneration() {
  const llm = useLLM()
  const providers = useProviderStore()

  function generateText(selection: {
    providerId: string
    model: string
    /** Sampling temperature for this task. Omit it to keep the provider default. */
    temperature?: number
    /** Output token cap for this task. Omit it to keep the provider default. */
    maxTokens?: number
  }, guard?: TextGenerationRouteGuard): GenerateText {
    return async (conversation, signal, tools) => {
      guard?.contextDispatch.assertCurrent()
      const provider = await providers.getChatProviderInstance(selection.providerId, { reasoning: 'disabled' })
      const guardedOptions: Pick<StreamOptions, 'providerId' | 'contextDispatch' | 'providerTools' | 'prepareConversation'> | undefined = guard && {
        providerId: selection.providerId,
        contextDispatch: guard.contextDispatch,
        providerTools: false,
        async prepareConversation(conversation, target) {
          await guard.assertProvider({ providerId: target.providerId, request: target.request })
          guard.contextDispatch.assertCurrent()
          return conversation
        },
      }
      let reply = ''
      await llm.stream(selection.model, provider, conversation, {
        ...guardedOptions,
        // A task with tools still follows the learned compatibility of the model, so a model without tools answers without them.
        supportsTools: !guard && tools ? undefined : false,
        taskTools: guard ? [] : tools,
        abortSignal: signal,
        ...(selection.temperature !== undefined ? { temperature: selection.temperature } : {}),
        ...(selection.maxTokens !== undefined ? { maxTokens: selection.maxTokens } : {}),
        onStreamEvent: (event) => {
          // Text before a tool call only leads up to the call. The reply is the text after the last call.
          if (event.type === 'tool-call')
            reply = ''
          if (event.type === 'text-delta')
            reply += event.text
        },
      })
      return reply
    }
  }

  return { generateText }
}
