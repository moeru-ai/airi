import type { Recipe } from '@proj-airi/core-agent'

import type { RecipeRecord } from '../../database/repos/recipes.repo'
import type { DocumentFields } from '../document-sync'

import { decodeAccountId, encodeAccountId } from '@proj-airi/server-sdk-shared/v2'
import { nanoid } from 'nanoid'

import * as v from 'valibot'

import { keptRecipeEntries } from '../../composables/data-maintenance-schemas'

/**
 * The fields of a recipe document.
 *
 * `content` holds what the recipe does together with its approval: the steps, the code, its cards, the grants of its
 * capabilities, its signature, and `approved`. The owner approves one version of all of them, so two devices never mix
 * the approval of one version with the code of another. A recipe that two devices changed at once gets a conflict copy.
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
  // A value that this version cannot read goes, for example a signature. The recipe itself stays.
  signed: v.fallback(keptRecipeEntries.signed, undefined),
  publishedName: v.fallback(keptRecipeEntries.publishedName, undefined),
  file: v.fallback(keptRecipeEntries.file, undefined),
})

/** The document id of the API takes 64 characters at most. */
const DOCUMENT_ID_MAX_LENGTH = 64

/**
 * A recipe id as a document id of the API. See {@link encodeAccountId}.
 *
 * An id that is too long stays as it is. The account then refuses the recipe, and it stays on the device.
 */
export function recipeDocumentId(recipeId: string): string {
  return encodeAccountId(recipeId, DOCUMENT_ID_MAX_LENGTH) ?? recipeId
}

/** The recipe id of a document id, or `undefined` when the document id is not one that {@link recipeDocumentId} made. */
export function recipeIdOfDocument(documentId: string): string | undefined {
  return decodeAccountId(documentId)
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
