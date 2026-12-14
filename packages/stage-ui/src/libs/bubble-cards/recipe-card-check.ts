import type { CardScript } from './script'

import { errorMessageFrom } from '@moeru/std'

import { evaluateCard, problemsOfProgram } from '../cards/program'

/** A card of a recipe, with the data of the part to check it on. */
export interface RecipeCardCheck {
  name: string
  template?: string
  data: unknown
}

/**
 * What keeps the cards of a recipe from drawing parts with the given data. A template must read its part through
 * `Query("part")`. A card script must load, and its `view` must return a program that draws. The model reads the
 * problems and fixes the cards or the data.
 *
 * A part has no state when a tool makes it, so each check reads `state` as `null`.
 */
export async function problemsOfRecipeCards(module: string | undefined, cards: readonly RecipeCardCheck[]): Promise<string[]> {
  const scripts = cards.filter(card => !card.template)
  let script: CardScript | undefined
  if (scripts.length > 0) {
    if (!module)
      return scripts.map(card => `The card "${card.name}" has no template, so the module must export \`cards.${card.name}\`.`)
    try {
      const { CardScript } = await import('./script')
      script = await CardScript.load(module, 'recipe-check.js')
    }
    catch (error) {
      return [`The module does not load: ${errorMessageFrom(error) ?? 'unknown error'}`]
    }
  }
  const problems: string[] = []
  try {
    for (const card of cards) {
      if (card.template) {
        const found = await problemsOfProgram(card.template, { key: 'part', data: { data: card.data, state: null } })
        problems.push(...found.map(problem => `Card "${card.name}": ${problem}`))
        // The most common slip reads a field of the part on the query itself.
        if (found.length > 0)
          problems.push(`Card "${card.name}": the Query gives \`{ data, state }\`, so a template reads a field of the part as \`q.data.<field>\`.`)
        continue
      }
      const view = script!.explainView(card.data, null, card.name)
      if ('problem' in view) {
        problems.push(`Card "${card.name}": ${view.problem}`)
        continue
      }
      problems.push(...evaluateCard(view.program, undefined, { scripted: true }).problems.map(problem => `Card "${card.name}": ${problem}`))
    }
  }
  finally {
    script?.dispose()
  }
  return problems
}
