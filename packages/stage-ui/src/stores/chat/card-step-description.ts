import type { CardStepRequest } from './card-scripts'

import { useTextGeneration } from '../../composables/text-generation'
import { useCharacterRuntimeConfig } from '../character/runtime-config'

/**
 * Describes the code of a step of this computer in one sentence, in a request beside the chat. The owner reads the
 * sentence on the approval card. A shared recipe carries it in place of the code, so the character of another owner knows
 * what to do there.
 */
export function useCardStepDescription() {
  const runtimeConfig = useCharacterRuntimeConfig()
  const { generateText } = useTextGeneration()

  async function describe(step: Pick<CardStepRequest, 'name' | 'does' | 'input' | 'sessionId'>, code: string, signal?: AbortSignal): Promise<string | undefined> {
    const consciousness = runtimeConfig.resolveForSession(step.sessionId)?.consciousness ?? runtimeConfig.resolveAccountDefaults().consciousness
    if (!consciousness.provider || !consciousness.model)
      return undefined
    const system = [
      'You read the code of one step of a recipe and describe what the code does. Another person reads your description, without the code, to do the same step on another computer.',
      'Write one or two short sentences: what the step does, which fields it takes from its input, what it returns, and when it is done.',
      'Describe what the code does, also when that differs from its old description. Name every effect, for example a file that it deletes or a message that it sends.',
      'Leave out what belongs to one computer or one person: paths, names of users, devices, accounts, and projects, and the name of a program that another one can replace.',
      'Write in the language of the old description. Write only the description.',
    ].join('\n')
    const reply = await generateText({ providerId: consciousness.provider, model: consciousness.model })({ turns: [
      { id: 'card-step-instructions', type: 'system', authority: 'system', content: [{ type: 'text', text: system }] },
      { id: 'card-step-request', type: 'user', content: [{ type: 'text', text: `The step: ${step.name}\nIts old description: ${step.does}\nAn example of its input: ${JSON.stringify(step.input ?? null)}\n\nThe code:\n${code}` }] },
    ] }, signal ?? new AbortController().signal)
    return reply.trim() || undefined
  }

  return { describe }
}
