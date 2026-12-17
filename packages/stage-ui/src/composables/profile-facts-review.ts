import type { ProfileFact } from '@proj-airi/chat-importers'

import { createProfileFactsReviewAgent } from '@proj-airi/agents/profile-facts-review'

import { useConsciousnessStore } from '../stores/modules/consciousness'
import { useTextGeneration } from './text-generation'

/**
 * Checks the facts of a pasted reply from another AI app with the chat model of the owner.
 *
 * The agent in `@proj-airi/agents/profile-facts-review` owns the prompt and the changes. This composable selects the
 * model: the chat model of the consciousness module, because the import has no model setting of its own.
 *
 * Returns:
 * - `available`, which tells whether a chat model is set.
 * - `review`, which resolves to the facts after the changes of the model and the count of changes. It rejects when
 *   no model is set, every request fails, or the signal aborts.
 */
export function useProfileFactsReview() {
  const consciousness = useConsciousnessStore()
  const { generateText } = useTextGeneration()

  function available() {
    return Boolean(consciousness.activeProvider && consciousness.activeModel)
  }

  async function review(facts: readonly ProfileFact[], signal: AbortSignal) {
    const providerId = consciousness.activeProvider
    const model = consciousness.activeModel
    if (!providerId || !model)
      throw new Error('No chat model is configured for the review of imported facts')

    return createProfileFactsReviewAgent({ generateText: generateText({ providerId, model }) }).review(facts, signal)
  }

  return { available, review }
}
