import type { Recipe } from '@proj-airi/core-agent'

import type { RecipeRecord } from '../../database/repos/recipes.repo'
import type { DocumentFields } from '../document-sync'

import { base64UrlEncode } from '@proj-airi/stage-shared/auth'
import { nanoid } from 'nanoid'
import * as v from 'valibot'

/**
 * The fields of a recipe document.
 *
 * `content` holds what the recipe does together with its approval: the steps, the code, its cards, the grants of its
 * capabilities, and `approved`. The owner approves one version of all of them, so two devices never mix the approval of
 * one version with the code of another. A recipe that two devices changed at once gets a conflict copy.
 */
export const RECIPE_FIELDS = {
  content: '/content',
  enabled: '/enabled',
  order: '/order',
  createdAt: '/created-at',
} as const

/** The checks that a recipe from another device must pass before it is stored. Each other key stays as it came. */
const RecipeContentSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  instructions: v.string(),
  keywords: v.array(v.string()),
  source: v.picklist(['user', 'model', 'imported']),
  approved: v.boolean(),
})

/** A recipe id as a document id of the API, which takes `[\w-]` only. Base64url keeps any id, also `user:<id>`. */
export function recipeDocumentId(recipeId: string): string {
  return base64UrlEncode(new TextEncoder().encode(recipeId))
}

/** The recipe id of a document id, or `undefined` when the document id is not one that {@link recipeDocumentId} made. */
export function recipeIdOfDocument(documentId: string): string | undefined {
  try {
    const base64 = documentId.replaceAll('-', '+').replaceAll('_', '/')
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), char => char.charCodeAt(0))
    const recipeId = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return recipeId && recipeDocumentId(recipeId) === documentId ? recipeId : undefined
  }
  catch {
    return undefined
  }
}

/** A JSON copy, without the keys whose value is `undefined`, so a compare with the account copy finds no change. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/** The fields of one recipe for the account. */
export function splitRecipe(record: RecipeRecord): DocumentFields {
  const { id: _id, enabled, ...content } = record.recipe
  return {
    [RECIPE_FIELDS.content]: plain(content),
    [RECIPE_FIELDS.enabled]: enabled,
    [RECIPE_FIELDS.order]: record.order,
    [RECIPE_FIELDS.createdAt]: record.createdAt,
  }
}

/**
 * The recipe of one account document, or `undefined` when the content is not a recipe. The fields come from another
 * device, so this is a trust boundary.
 */
export function joinRecipe(recipeId: string, fields: DocumentFields, updatedAt: number): RecipeRecord | undefined {
  const content = v.safeParse(RecipeContentSchema, fields[RECIPE_FIELDS.content])
  if (!content.success)
    return undefined
  const order = fields[RECIPE_FIELDS.order]
  const createdAt = fields[RECIPE_FIELDS.createdAt]
  const recipe = { ...content.output, id: recipeId, enabled: fields[RECIPE_FIELDS.enabled] === true } as Recipe
  return {
    id: recipeId,
    recipe,
    order: typeof order === 'number' && Number.isFinite(order) ? order : updatedAt,
    createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : updatedAt,
    updatedAt,
  }
}

/**
 * A new recipe that keeps the local content of a recipe that lost a conflict. It has a new id of its source, and it
 * waits switched off, so two copies of one recipe never both run.
 */
export function recipeConflictCopy(fields: DocumentFields, order: number, updatedAt: number): RecipeRecord | undefined {
  const joined = joinRecipe('', { ...fields, [RECIPE_FIELDS.enabled]: false, [RECIPE_FIELDS.order]: order }, updatedAt)
  if (!joined)
    return undefined
  const id = `${joined.recipe.source}:${nanoid()}`
  return { ...joined, id, recipe: { ...joined.recipe, id }, createdAt: updatedAt }
}
