import type { Recipe, RecipeToken } from '@proj-airi/core-agent'

import type { RecipeFields } from '../stores/recipes'
import type { KeptRecipe, RecipeJudge } from './recipe-signature'

import { RECIPE_PERMISSION_KINDS, repeatedPermissionKinds } from '@proj-airi/core-agent'
import { RecipeTokenSchema } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

import { recipeCardsSchema, recipeDecisionActionSchema, recipeDecisionQuestionSchema } from '../composables/data-maintenance-schemas'
import { decisionTargetsOf } from './recipe-content'
import { passedTokenOf, publishedOf, recipeHashOf } from './recipe-signature'

/**
 * A recipe as a file, to share it or move it to another device. The file holds what the recipe does, its code, its
 * cards, and the permissions that its code uses. It holds no id, switch, approval, source, or grant, because those
 * belong to the device that imports it. A signed recipe also has the token of its signature.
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

export interface RecipeFile {
  recipe: RecipeFields
  /** The `recipe` member as the file has it, also with the keys that this version does not know. The signature covers it. */
  content: { name: string }
  /** The token of the signature. A file without a token, or with one that is no token, has none. */
  token?: RecipeToken
}

/**
 * The file of a recipe, as JSON text. A recipe that still does what its author signed leaves with the signature and the
 * name of the author, so the next person can verify it. A changed recipe leaves without a signature, and so does one
 * whose signature `judge` finds invalid.
 *
 * @example
 * await recipeFileOf({ name: 'Morning', description: 'At the first chat of a day', instructions: 'Say good morning.', keywords: [] }, undefined)
 * // => '{\n  "format": "airi-recipe",\n  "version": 1,\n  "recipe": { "name": "Morning", ... }\n}'
 */
export async function recipeFileOf(recipe: KeptRecipe, judge: RecipeJudge | undefined): Promise<string> {
  // The grants of the owner and what the cards stored stay on this device. The device that imports the file asks again.
  // The stored data is about the owner, for example a history of results, so a shared file never carries it.
  const { member } = await publishedOf(recipe)
  const signature = await passedTokenOf(recipe, judge)
  return JSON.stringify({ format: 'airi-recipe', version: 1, recipe: member, ...(signature ? { signature } : {}) }, null, 2)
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
export function readRecipeFile(text: string, knownRecipeIds: ReadonlySet<string>): RecipeFile | undefined {
  let json: { recipe: { name: string }, signature?: unknown }
  try {
    json = JSON.parse(text)
  }
  catch {
    return undefined
  }
  const parsed = v.safeParse(recipeFileSchema, json)
  if (!parsed.success)
    return undefined
  const token = v.safeParse(RecipeTokenSchema, json.signature)
  const file = { content: json.recipe, ...(token.success ? { token: token.output } : {}) }
  const { decision, ...recipe } = parsed.output.recipe
  if (!decision)
    return { ...file, recipe }
  const actions = Object.fromEntries(Object.entries(decision.actions).filter(([, action]) => action.kind !== 'recipe' || knownRecipeIds.has(action.recipeId)))
  return { ...file, recipe: { ...recipe, decision: { ...decision, actions } } }
}

/**
 * A recipe of a backup, without a file member that does not fit it. A backup is a file from outside, so the hash in it
 * proves nothing until this device reads the same content from the member.
 *
 * An import drops the answers that lead to recipes that the device did not have. The answers that the recipe still has
 * tell which ones it dropped, so the recipes of this device change nothing.
 */
export async function recipeWithFittingMember(recipe: Recipe): Promise<Recipe> {
  const { file, ...rest } = recipe
  if (!file)
    return recipe
  const read = readRecipeFile(JSON.stringify({ format: 'airi-recipe', version: 1, recipe: file.member }), decisionTargetsOf(recipe.decision))
  return read && await recipeHashOf(read.recipe) === file.stored ? recipe : rest
}
