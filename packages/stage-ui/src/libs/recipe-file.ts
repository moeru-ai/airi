import type { RecipeToken } from '@proj-airi/core-agent'

import type { RecipeFields } from '../stores/recipes'
import type { KeptRecipe, RecipeJudge } from './recipe-signature'

import { RecipeTokenSchema } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

import { readRecipeMember } from './recipe-member'
import { passedOnOf } from './recipe-signature'

/**
 * A recipe as a file, to share it or move it to another device. The file holds what the recipe does, its code, its
 * cards, and the permissions that its code uses. It holds no id, switch, approval, source, or grant, because those
 * belong to the device that imports it. A signed recipe also has the token of its signature.
 */
const recipeFileSchema = v.object({
  format: v.literal('airi-recipe'),
  version: v.literal(1),
  recipe: v.unknown(),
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
  const { member, signature } = await passedOnOf(recipe, judge)
  return JSON.stringify({ format: 'airi-recipe', version: 1, recipe: member, signature }, null, 2)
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

/** Reads the file of a recipe. See {@link readRecipeMember} for the answers that lead to other recipes. */
export function readRecipeFile(text: string, knownRecipeIds: ReadonlySet<string>): RecipeFile | undefined {
  let json: { recipe: { name: string }, signature?: unknown }
  try {
    json = JSON.parse(text)
  }
  catch {
    return undefined
  }
  const recipe = v.is(recipeFileSchema, json) ? readRecipeMember(json.recipe, knownRecipeIds) : undefined
  if (!recipe)
    return undefined
  const token = v.safeParse(RecipeTokenSchema, json.signature)
  return { recipe, content: json.recipe, ...(token.success ? { token: token.output } : {}) }
}
