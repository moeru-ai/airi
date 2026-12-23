import type { Provider } from '@xsai-ext/providers/core'
import type { LanguageModelOptions } from '@xsai/text'

import type { ChatReasoningCapability, ChatReasoningChoice, ModelReasoning } from './types'

/** A model without a control that AIRI knows. A request then names no choice. */
const NO_REASONING: ModelReasoning = { choices: [] }

/** A model that only turns thinking on or off. */
export const REASONING_SWITCH: ModelReasoning = { choices: ['disabled', 'enabled'] }

/** The request fields that carry a choice. */
export interface ReasoningFields {
  extraBody?: Record<string, unknown>
  reasoningEffort?: LanguageModelOptions['reasoningEffort']
}

/** The thinking that the snapshot lists for one model. */
type CatalogThinking = NonNullable<NonNullable<Provider['models'][string]['capabilities']>['reasoning']>

/**
 * Reads the choices of each model from an `@xsai-ext/providers-data` snapshot. The snapshot lists the levels of a model
 * from the least to the most thinking.
 */
export function catalogReasoning(catalog: Provider, options: {
  /**
   * The choices of a model that the snapshot does not list.
   *
   * @default none
   */
  unlisted?: ModelReasoning
  /** The levels of a model with a token budget, for an endpoint that turns a level into a budget. */
  budgetLevels?: readonly string[]
} = {}): ChatReasoningCapability['of'] {
  return (model) => {
    const listed = catalog.models[model]
    if (!listed)
      return options.unlisted ?? NO_REASONING
    return listed.capabilities?.reasoning?.supported ? choicesOf(listed.capabilities.reasoning, options.budgetLevels) : NO_REASONING
  }
}

/** The choices of a model that the snapshot lists with thinking. */
function choicesOf(reasoning: CatalogThinking, budgetLevels: readonly string[] | undefined): ModelReasoning {
  // Groq lists `default` as a level. A request without a choice means the same.
  const levels = reasoning.effort?.filter(level => level !== 'none' && level !== 'default')
    ?? (reasoning.budget ? budgetLevels : undefined)
    ?? []
  const turnsOff = reasoning.toggle === true || reasoning.effort?.includes('none') === true
  return {
    choices: [
      ...turnsOff ? ['disabled'] : [],
      ...levels.length === 0 && reasoning.toggle ? ['enabled'] : levels,
    ],
    default: defaultOf(reasoning.default),
  }
}

/** The snapshot gives a default as `{ type: 'effort', value: 'high' }` or `{ type: 'toggle', value: true }`. */
function defaultOf(value: unknown): ChatReasoningChoice | undefined {
  if (typeof value !== 'object' || value === null || !('value' in value))
    return undefined
  if (typeof value.value === 'boolean')
    return value.value ? 'enabled' : 'disabled'
  if (typeof value.value === 'string')
    return value.value === 'none' ? 'disabled' : value.value
  return undefined
}

/**
 * Finds the choice of a model that comes closest to a requested one. Off takes the lowest level on a model that always
 * thinks, because a request with Off fails there. A level that the model does not list gives undefined, so the
 * request names no choice and the model uses its default.
 */
export function resolveReasoning(reasoning: ModelReasoning, requested: ChatReasoningChoice | undefined): ChatReasoningChoice | undefined {
  if (requested === undefined || reasoning.choices.includes(requested))
    return requested
  const levels = reasoning.choices.filter(choice => choice !== 'disabled' && choice !== 'enabled')
  if (requested === 'disabled')
    return levels[0]
  if (requested === 'enabled')
    return levels.find(level => level === 'medium') ?? levels.find(level => level === 'high')
  return undefined
}

/** Writes the choice of one request in the fields of its provider. */
export function reasoningFields(capability: ChatReasoningCapability | undefined, model: string, requested: ChatReasoningChoice | undefined): ReasoningFields {
  const choice = capability && resolveReasoning(capability.of(model), requested)
  if (choice === undefined)
    return {}
  if (choice !== 'disabled' && choice !== 'enabled')
    return { reasoningEffort: choice }
  if (capability?.switchBody)
    return { extraBody: capability.switchBody(choice === 'enabled') }
  return { reasoningEffort: choice === 'enabled' ? 'medium' : 'none' }
}
