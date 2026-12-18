import type { Recipe } from '@proj-airi/core-agent'

import type { StoredRecipeValue } from '../libs/bubble-cards/card-storage'

import { errorMessageFrom } from '@moeru/std'

import { recipeCardKind } from '../libs/bubble-cards'
import { storedFor } from '../libs/bubble-cards/card-storage'
import { readCardNow } from '../libs/bubble-cards/recipe-card-check'
import { recipeScriptOf } from '../libs/bubble-cards/recipe-scripts'
import { recipeToolName, recipeToolPrefix } from './recipe-tools'

/**
 * The part of a recipe that the host writes from its module, for the character that uses the recipe: each card with
 * its kind, its example, and the actions that it lists on the example, the tools of the module, and whether the cards
 * keep a storage. The manual of the recipe says what these mean. This part comes from the code, so it never drifts from
 * it, and the character never guesses a field, an event, or a tool. A recipe without cards gives an empty text.
 *
 * `load` reads the storage of the recipe for the actions. It runs before the module loads, so no await comes between
 * taking the script and reading it.
 */
export async function recipeReferenceOf(recipe: Recipe, load: () => Promise<StoredRecipeValue | undefined>): Promise<string> {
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
    const { actions } = readCardNow(script, card.name, card.example.data, null, storage)
    if (!actions.length) {
      lines.push('  A new part of it lists no actions.')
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
  lines.push('- A shown part lists the actions that it takes now. Send only those, with builtIn_cardEvent. When no action does what the owner asks, the owner does it on the card. Say so, and never say that you changed the card.')
  const tools = script.keys(['tools'])
  if (tools.length) {
    lines.push('- Tools of the recipe:')
    for (const name of tools) {
      const description = script.read(['tools', name, 'description'])
      lines.push(`  - ${recipeToolName(recipeToolPrefix(recipe.id), name)}: ${typeof description === 'string' ? description : name}`)
    }
  }
  lines.push(script.storage() ? '- The cards keep a storage that every chat reads.' : '- The cards keep no storage beyond one part.')
  return lines.join('\n')
}
