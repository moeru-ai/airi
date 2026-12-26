import type { RecipeRecord } from '../../database/repos/recipes.repo'

import { describe, expect, it } from 'vitest'

import { joinRecipe, RECIPE_FIELDS, recipeConflictCopy, recipeDocumentId, recipeIdOfDocument, splitRecipe } from './recipe-fields'

function recordOf(overrides: Partial<RecipeRecord['recipe']> = {}): RecipeRecord {
  return {
    id: 'user:abc_-1',
    recipe: {
      id: 'user:abc_-1',
      name: 'Morning note',
      description: 'When the owner says good morning',
      instructions: 'Write a short note',
      keywords: ['morning'],
      source: 'user',
      enabled: true,
      approved: true,
      module: 'export const cards = {}',
      ...overrides,
    },
    order: 3,
    createdAt: 100,
    updatedAt: 200,
  }
}

describe('recipe document ids', () => {
  it('turns each recipe id into an id that the API takes, and back', () => {
    for (const id of ['user:abc_-1', 'model:x', 'imported:日本']) {
      const documentId = recipeDocumentId(id)
      expect(documentId).toMatch(/^[\w-]{1,64}$/)
      expect(recipeIdOfDocument(documentId)).toBe(id)
    }
  })

  it('refuses a document id that no recipe id makes', () => {
    expect(recipeIdOfDocument('!!')).toBeUndefined()
    expect(recipeIdOfDocument('')).toBeUndefined()
  })
})

describe('splitRecipe and joinRecipe', () => {
  it('keeps the approval in the field of the content', () => {
    const fields = splitRecipe(recordOf())
    expect(Object.keys(fields).sort()).toEqual(Object.values(RECIPE_FIELDS).sort())
    expect(fields[RECIPE_FIELDS.content]).toMatchObject({ approved: true, module: 'export const cards = {}' })
    expect(fields[RECIPE_FIELDS.content]).not.toHaveProperty('id')
  })

  it('leaves out keys without a value, so a compare with the account copy finds no change', () => {
    const fields = splitRecipe(recordOf({ decision: undefined }))
    expect(fields[RECIPE_FIELDS.content]).not.toHaveProperty('decision')
  })

  it('joins the fields into the same recipe', () => {
    const record = recordOf()
    const joined = joinRecipe(record.id, splitRecipe(record), 500)
    expect(joined).toEqual({ ...record, updatedAt: 500 })
  })

  it('refuses content that is not a recipe', () => {
    expect(joinRecipe('user:a', { [RECIPE_FIELDS.content]: { name: 1 } }, 0)).toBeUndefined()
    expect(joinRecipe('user:a', {}, 0)).toBeUndefined()
  })
})

describe('recipeConflictCopy', () => {
  it('keeps the local content under a new id of its source, switched off', () => {
    const copy = recipeConflictCopy(splitRecipe(recordOf()), 9, 700)
    expect(copy?.id).toMatch(/^user:/)
    expect(copy?.id).not.toBe('user:abc_-1')
    expect(copy?.recipe.id).toBe(copy?.id)
    expect(copy?.recipe.enabled).toBe(false)
    expect(copy?.order).toBe(9)
  })
})
