import type { Recipe } from '@proj-airi/core-agent'

import type { StoredRecipeValue } from '../libs/bubble-cards/card-storage'

import { errorMessageFrom } from '@moeru/std'

import { recipeCardKind } from '../libs/bubble-cards'
import { storedFor } from '../libs/bubble-cards/card-storage'
import { readCardNow } from '../libs/bubble-cards/recipe-card-check'
import { recipeScriptOf } from '../libs/bubble-cards/recipe-scripts'
import { recipeToolNamesOf } from './recipe-tools'

/** The manual of a recipe as the character reads it when it uses the recipe: its steps, and what the host read from its code. */
export interface RecipeManual {
  instructions: string
  /** What the host read from the code of the cards (see `recipeReferenceOf`). A recipe without cards has none. */
  reference?: string
}

/**
 * Loads the manual of a recipe for a run. Every way to start a recipe reads it: a code word of the owner, the recipe
 * tool, an answer of a decision, and a background task. `registered` holds the recipes whose tools the run registers,
 * in their order, so the manual names the tools that the run has (see `recipeToolNamesOf`). `load` reads the storage of
 * the recipe.
 */
export async function recipeManualOf(recipe: Recipe, registered: readonly Recipe[], load: () => Promise<StoredRecipeValue | undefined>): Promise<RecipeManual> {
  // Only a recipe with cards has a part that the host reads from its code.
  if (!recipe.module || !recipe.cards?.length)
    return { instructions: recipe.instructions.trim() }
  const toolNames = (await recipeToolNamesOf(registered)).get(recipe.id)
  const reference = await recipeReferenceOf(recipe, load, toolNames)
  return { instructions: recipe.instructions.trim(), ...(reference ? { reference } : {}) }
}

/**
 * The part of a recipe that the host writes from its module, for the character that uses the recipe: each card with
 * its kind, its example, and the actions that it lists on the example, the tools of the module, and whether the cards
 * keep a storage. The manual of the recipe says what these mean. This part comes from the code, so it never drifts from
 * it, and the character never guesses a field, an event, or a tool. A recipe without cards gives an empty text.
 *
 * `load` reads the storage of the recipe for the actions. It runs before the module loads, so no await comes between
 * taking the script and reading it. `toolNames` holds the names that the run gives the tools of the module, by their
 * names in `tools`.
 */
async function recipeReferenceOf(recipe: Recipe, load: () => Promise<StoredRecipeValue | undefined>, toolNames: ReadonlyMap<string, string> | undefined): Promise<string> {
  if (!recipe.module || !recipe.cards?.length)
    return ''
  let record: StoredRecipeValue | undefined
  let script: Awaited<ReturnType<typeof recipeScriptOf>>
  try {
    record = await load()
    script = await recipeScriptOf(recipe)
  }
  catch (error) {
    return `The cards of this recipe do not load now: ${errorMessageFrom(error) ?? 'unknown error'}`
  }

  const storage = storedFor(script, record)
  const lines = ['The host read these from the code of the recipe:']
  for (const card of recipe.cards) {
    lines.push(`- Card "${card.name}", kind \`${recipeCardKind(recipe.id, card.name)}\`. Example data: ${JSON.stringify(card.example.data)}. Example text: ${card.example.text}`)
    const { problems, advice, actions } = readCardNow(script, card.name, card.example.data, null, storage)
    if (!actions.length) {
      // A card that does not draw, or whose actions throw, lists none. The manual says so, never that it has none.
      const failed = [...problems, ...advice]
      lines.push(failed.length ? `  Its actions do not read now: ${failed.join(' ')}` : '  A new part of it lists no actions.')
      continue
    }
    lines.push('  The actions of a new part of it:')
    for (const action of actions) {
      const value = action.parameters ? ` Value: ${JSON.stringify(action.parameters)}.` : ''
      const example = action.example === undefined ? '' : ` Example: ${JSON.stringify(action.example)}.`
      lines.push(`  - ${action.name}: ${action.description}${value}${example}`)
    }
  }
  // A card lists its actions from its state, for example a move only on the turn of the owner, so the actions of a
  // shown part decide what the character can send.
  lines.push('- A shown part lists the actions that it takes now. When the owner asks you to work the card, send only those, with builtIn_cardEvent. When no action does what the owner asks, the owner does it on the card. Say so, and never say that you changed the card. builtIn_cardEvent says how to answer what a card asks you.')
  if (toolNames?.size) {
    lines.push('- Tools of the recipe:')
    for (const [name, toolName] of toolNames) {
      const description = script.read(['tools', name, 'description'])
      lines.push(`  - ${toolName}: ${typeof description === 'string' ? description : name}`)
    }
  }
  lines.push(script.storage() ? '- The cards keep a storage that every chat reads.' : '- The cards keep no storage beyond one part.')
  return lines.join('\n')
}
