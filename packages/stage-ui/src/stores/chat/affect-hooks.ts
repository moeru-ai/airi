import type { EmotionPayload } from '../../constants/emotions'
import type { ChatHookRegistry } from './hooks'

import { errorMessageFrom } from '@moeru/std'

import { extractActEmotions } from '../../libs/act-emotion'

interface AffectHookOptions {
  observe: (persona: string, emotions: EmotionPayload[], now?: number) => unknown
  personaOf: (sessionId: string) => string
  now?: () => number
}

/**
 * Feeds the ACT emotions of a finished assistant reply into the affect store as one interaction.
 *
 * The hook is registered on the chat agent hooks registry. A failed write is logged and never fails the chat turn.
 * Returns the unsubscribe function of the hook.
 */
export function registerAffectHooks(hooks: Pick<ChatHookRegistry, 'onAssistantMessage'>, options: AffectHookOptions) {
  const now = options.now ?? (() => Date.now())
  return hooks.onAssistantMessage(async (_message, messageText, context) => {
    const persona = options.personaOf(context.sessionId)
    if (!persona)
      return
    const emotions = extractActEmotions(messageText)
    if (emotions.length === 0)
      return
    try {
      await options.observe(persona, emotions, now())
    }
    catch (error) {
      console.warn('[affect] Failed to record an emotion:', errorMessageFrom(error))
    }
  })
}
