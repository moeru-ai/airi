import type { CardScript } from './script'

import { errorMessageFrom } from '@moeru/std'

import { evaluateCard } from '../cards/program'

/** A card of a recipe, with the data of the part to check it on. */
export interface RecipeCardCheck {
  name: string
  data: unknown
}

/**
 * What keeps the cards of a recipe from drawing parts with the given data. The module must load, and the `view` of
 * each card script must return a program that draws. The model reads the problems and fixes the cards or the data.
 *
 * A part has no state when a tool makes it, so each check reads `state` as `null`.
 */
export async function problemsOfRecipeCards(module: string | undefined, cards: readonly RecipeCardCheck[]): Promise<string[]> {
  if (cards.length === 0)
    return []
  if (!module)
    return cards.map(card => `The card "${card.name}" needs a module that exports \`cards.${card.name}\`.`)
  let script: CardScript
  try {
    const { CardScript } = await import('./script')
    script = await CardScript.load(module, 'recipe-check.js')
  }
  catch (error) {
    return [`The module does not load: ${errorMessageFrom(error) ?? 'unknown error'}`]
  }
  const problems: string[] = []
  try {
    for (const card of cards) {
      const view = script.explainView(card.data, null, card.name)
      if ('problem' in view) {
        problems.push(`Card "${card.name}": ${view.problem}`)
        continue
      }
      problems.push(...evaluateCard(view.program, undefined, { scripted: true }).problems.map(problem => `Card "${card.name}": ${problem}`))
    }
  }
  finally {
    script.dispose()
  }
  return problems
}
