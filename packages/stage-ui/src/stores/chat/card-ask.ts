import type { Recipe } from '../recipes'

import { errorMessageFrom } from '@moeru/std'
import { readJsonReply } from '@proj-airi/agents'

import { useTextGeneration } from '../../composables/text-generation'
import { useAiriCardStore } from '../modules/airi-card'
import { useConsciousnessStore } from '../modules/consciousness'
import { composeSystemPrompt } from './prompt-recipe'
import { useChatSessionStore } from './session-store'

/** What the card asks, and where the card is. */
export interface CardAsk {
  recipe: Recipe
  /** The session of the part. A preview in Settings has none and asks the selected character. */
  sessionId?: string
  /** The name of the card in its recipe. */
  card: string
  /** The text of the part as it shows now. */
  text: string
  prompt: string
}

/** Special tokens of a model, for example the act tags of a persona, which a card cannot read. */
const SPECIAL_TOKENS = /<\|[^|]*\|>/g

/**
 * Reads the reply of the character for the card. A reply that is JSON, also inside a code fence, becomes the parsed
 * value, so the script reads its fields. Any other reply stays text.
 *
 * @example
 * answerOf('```json\n{ "row": 7, "say": "Your turn" }\n```')
 * // => { row: 7, say: 'Your turn' }
 */
export function answerOf(reply: string): unknown {
  const text = reply.replace(SPECIAL_TOKENS, '').trim()
  try {
    const value = readJsonReply(text)
    // A bare number or word parses as JSON too, but the card asked in words, so it reads words.
    return typeof value === 'object' && value !== null ? value : text
  }
  catch {
    return text
  }
}

/**
 * Asks the character for a card, as the effect `ask` does. The character answers with its persona and the steps of the
 * recipe, without tools, and the conversation does not see the ask. The caller checks the capability `model` first.
 */
export function useCardAsk() {
  const sessions = useChatSessionStore()
  const characters = useAiriCardStore()
  const consciousness = useConsciousnessStore()
  const { generateText } = useTextGeneration()

  async function ask(request: CardAsk, signal?: AbortSignal): Promise<{ value: unknown } | { error: string }> {
    if (!consciousness.activeProvider || !consciousness.activeModel)
      return { error: 'No chat model is configured.' }
    const [member] = request.sessionId ? sessions.characterMembersOf(request.sessionId) : []
    const persona = member || characters.activeCardId
    const steps = request.recipe.instructions.trim()
    const system = [
      composeSystemPrompt(characters.getSystemPrompt(persona)),
      '',
      `A card of your recipe "${request.recipe.name}" asks you something. Your reply goes back to the card, not to the chat.`,
      steps ? `The steps of the recipe:\n${steps}` : '',
      'Answer the request in one reply. When the request asks for JSON, write only the JSON.',
      'When your JSON has a `line`, you say that line to the owner with your voice. Write it as one short sentence to say aloud.',
    ].join('\n')
    try {
      const reply = await generateText({ providerId: consciousness.activeProvider, model: consciousness.activeModel })({ turns: [
        { id: 'card-ask-instructions', type: 'system', authority: 'system', content: [{ type: 'text', text: system }] },
        { id: 'card-ask-request', type: 'user', content: [{ type: 'text', text: `The card "${request.card}" shows:\n${request.text}\n\nIt asks you:\n${request.prompt}` }] },
      ] }, signal ?? new AbortController().signal)
      return { value: answerOf(reply) }
    }
    catch (error) {
      return { error: errorMessageFrom(error) ?? 'The model did not answer.' }
    }
  }

  return { ask }
}
