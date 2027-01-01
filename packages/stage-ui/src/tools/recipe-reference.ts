import type { Recipe, RecipeCard } from '@proj-airi/core-agent'

import type { StoredRecipeValue } from '../libs/bubble-cards/card-storage'
import type { RecipeScriptOf } from '../libs/bubble-cards/recipe-scripts'
import type { CardScript } from '../libs/bubble-cards/script'

import { errorMessageFrom } from '@moeru/std'
import { commandWordsOf } from '@proj-airi/core-agent'

import { recipeCardKind } from '../libs/bubble-cards'
import { storedFor } from '../libs/bubble-cards/card-storage'
import { readCardNow } from '../libs/bubble-cards/recipe-card-check'
import { startEventOf } from '../libs/bubble-cards/script'
import { recipeToolNamesOf } from './recipe-tools'

/** The manual of a recipe as the character reads it when it uses the recipe: its steps, and what the host read from its code. */
export interface RecipeManual {
  instructions: string
  /** What the host read from the code of the cards (see `recipeReferenceOf`). A recipe without cards has none. */
  reference?: string
}

/**
 * Loads the manual of a recipe for a run. `registered` must be the list that the run registers tools from, in its order,
 * because that list names the tools (see `recipeToolNamesOf`), and the manual names the tools that the run has.
 */
export async function recipeManualOf(recipe: Recipe, registered: readonly Recipe[], load: () => Promise<StoredRecipeValue | undefined>, scriptOf: RecipeScriptOf): Promise<RecipeManual> {
  // Only a recipe with cards has a part that the host reads from its code.
  if (!recipe.module || !recipe.cards?.length)
    return { instructions: recipe.instructions.trim() }
  const toolNames = (await recipeToolNamesOf(registered, scriptOf)).get(recipe.id)
  const reference = await recipeReferenceOf(recipe, recipe.cards, load, scriptOf, toolNames)
  return { instructions: recipe.instructions.trim(), ...(reference ? { reference } : {}) }
}

/**
 * The part of a manual that the host reads from the code of the recipe, so it never drifts from the code.
 *
 * `load` reads the storage of the recipe for the actions. It runs before the module loads, so no await comes between
 * taking the script and reading it. `toolNames` holds the names that the run gives the tools of the module, by their
 * names in `tools`.
 */
async function recipeReferenceOf(recipe: Recipe, cards: readonly RecipeCard[], load: () => Promise<StoredRecipeValue | undefined>, scriptOf: RecipeScriptOf, toolNames: ReadonlyMap<string, string> | undefined): Promise<string> {
  let record: StoredRecipeValue | undefined
  let script: CardScript
  try {
    record = await load()
    script = await scriptOf(recipe)
  }
  catch (error) {
    return `The cards of this recipe do not load now: ${errorMessageFrom(error) ?? 'unknown error'}`
  }

  const storage = storedFor(script, record)
  const lines = ['The host read these from the code of the recipe:']
  for (const card of cards) {
    lines.push(`- Card "${card.name}", kind \`${recipeCardKind(recipe.id, card.name)}\`. Example data: ${JSON.stringify(card.example.data)}. Example text: ${card.example.text}`)
    const { problems, advice, actions } = readCardNow(script, card.name, card.example.data, null, storage)
    if (!actions.length) {
      // A card that does not draw, or whose actions throw, lists none. The manual says so, never that it has none. A card
      // without `actions` takes the events that its steps name (see `builtIn_cardEvent`), so the manual tells it apart
      // from a card whose list is empty now.
      const failed = [...problems, ...advice]
      if (failed.length)
        lines.push(`  Its actions do not read now: ${failed.join(' ')}`)
      else
        lines.push(script.typeOf(['cards', card.name, 'actions']) === 'function' ? '  A new part of it lists no actions.' : '  It defines no actions.')
      continue
    }
    lines.push('  The actions of a new part of it:')
    for (const action of actions) {
      const value = action.parameters ? ` Value: ${JSON.stringify(action.parameters)}.` : ''
      const example = action.example === undefined ? '' : ` Example: ${JSON.stringify(action.example)}.`
      lines.push(`  - ${action.name}: ${action.description}${value}${example}`)
    }
  }
  const start = script.start()
  if (start)
    lines.push(`- To start the recipe, show its card "${start.card}" with the data ${JSON.stringify(start.data)}, then send it the event \`start\` with the value ${JSON.stringify(startEventOf(commandWordsOf(recipe.keywords)[0] ?? '').value)}, where \`text\` takes what the owner said for the card. A code word of the recipe does this without you.`)
  // A card lists its actions from its state, for example a move only on the turn of the owner. builtIn_cardEvent says
  // which events the character sends.
  lines.push('- A shown part lists the actions that it takes now, which can differ from the actions of a new part.')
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
