import type { RecipeFields } from '../stores/recipes'

import { RECIPE_PERMISSION_KINDS, repeatedPermissionKinds } from '@proj-airi/core-agent'

import * as v from 'valibot'

import { recipeCardsSchema, recipeDecisionActionSchema, recipeDecisionQuestionSchema } from '../composables/data-maintenance-schemas'

/**
 * A recipe as a file, to share it or move it to another device. The file holds what the recipe does, its code, its
 * cards, and the permissions that its code uses. It holds no id, switch, approval, source, or grant, because those
 * belong to the device that imports it.
 */
const recipeFileSchema = v.object({
  format: v.literal('airi-recipe'),
  version: v.literal(1),
  recipe: v.object({
    name: v.pipe(v.string(), v.trim(), v.minLength(1)),
    description: v.string(),
    instructions: v.string(),
    decision: v.optional(v.strictObject({
      question: recipeDecisionQuestionSchema,
      actions: v.record(v.string(), recipeDecisionActionSchema),
    })),
    keywords: v.array(v.string()),
    background: v.optional(v.boolean()),
    module: v.optional(v.string()),
    cards: v.optional(recipeCardsSchema),
    permissions: v.optional(v.pipe(
      v.array(v.strictObject({ kind: v.picklist(RECIPE_PERMISSION_KINDS), purpose: v.pipe(v.string(), v.trim(), v.minLength(1)) })),
      v.check(list => repeatedPermissionKinds(list).length === 0, 'A recipe declares a capability twice. Each capability has one purpose.'),
    )),
  }),
})

/**
 * The file of a recipe, as JSON text.
 *
 * @example
 * recipeFileOf({ name: 'Morning', description: 'At the first chat of a day', instructions: 'Say good morning.', keywords: [] })
 * // => '{\n  "format": "airi-recipe",\n  "version": 1,\n  "recipe": { "name": "Morning", ... }\n}'
 */
export function recipeFileOf(recipe: RecipeFields): string {
  const { name, description, instructions, decision, keywords, background, module, cards } = recipe
  // The grants of the owner and what the cards stored stay on this device. The device that imports the file asks again.
  // The stored data is about the owner, for example a history of results, so a shared file never carries it.
  const permissions = recipe.permissions?.map(({ kind, purpose }) => ({ kind, purpose }))
  return JSON.stringify({ format: 'airi-recipe', version: 1, recipe: { name, description, instructions, decision, keywords, background, module, cards, permissions } }, null, 2)
}

/**
 * The name of the file of a recipe. Characters that a file system refuses become dashes.
 *
 * @example
 * recipeFileNameOf('Morning / Night')
 * // => 'Morning - Night.airi-recipe.json'
 */
export function recipeFileNameOf(name: string): string {
  const safe = name.replace(/[\\/:*?"<>|]/g, '-').trim()
  return `${safe || 'recipe'}.airi-recipe.json`
}

/**
 * Reads the file of a recipe.
 *
 * A decision answer that leads to another recipe names that recipe by its id on the device that exported it. The
 * answers whose recipe this device does not have drop, so they reply as usual.
 */
export function readRecipeFile(text: string, knownRecipeIds: ReadonlySet<string>): RecipeFields | undefined {
  let json: unknown
  try {
    json = JSON.parse(text)
  }
  catch {
    return undefined
  }
  const parsed = v.safeParse(recipeFileSchema, json)
  if (!parsed.success)
    return undefined
  const { decision, ...recipe } = parsed.output.recipe
  if (!decision)
    return recipe
  const actions = Object.fromEntries(Object.entries(decision.actions).filter(([, action]) => action.kind !== 'recipe' || knownRecipeIds.has(action.recipeId)))
  return { ...recipe, decision: { ...decision, actions } }
}
