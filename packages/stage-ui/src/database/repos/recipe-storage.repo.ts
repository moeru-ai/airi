import type { StoredRecipeValue } from '../../libs/bubble-cards/card-storage'

import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

/**
 * The storage of one recipe for one account: the value, the version of `storage` that the module declared when it wrote
 * the value, and when it wrote it.
 */
export interface RecipeStorageRecord extends StoredRecipeValue {
  updatedAt: number
}

const records = prefixStorage(storage, 'recipe-storage')

/**
 * The key of the storage of a recipe for an account. Each account of the device keeps its own, as it keeps its own
 * sessions. The recipe comes first, so a removal of the recipe finds the storage of every account by its prefix.
 * unstorage reads `/` in a key as `:`, so the key uses `:`, as the listed keys show it.
 */
const keyOf = (recipeId: string, userId: string) => `${recipeId}:${userId}`

/** A value from a card script can hold arrays that IndexedDB cannot clone, so each record goes in as a JSON copy. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/**
 * What the cards of a recipe keep beyond one part, for example a history, a streak, or settings, one record for each
 * recipe and account. It stays on the device, and account sync does not carry it. The part runtime of the chat is its one
 * writer.
 */
export const recipeStorageRepo = {
  /** The stored record, or `undefined` before the first write. */
  async get(recipeId: string, userId: string): Promise<RecipeStorageRecord | undefined> {
    return await records.getItemRaw<RecipeStorageRecord>(keyOf(recipeId, userId)) ?? undefined
  },
  async set(recipeId: string, userId: string, value: unknown, version: number, updatedAt: number) {
    await records.setItemRaw<RecipeStorageRecord>(keyOf(recipeId, userId), plain({ value, version, updatedAt }))
  },
  /** Removes the storage of a recipe for one account, when the owner clears it on the edit page. */
  async remove(recipeId: string, userId: string) {
    await records.removeItem(keyOf(recipeId, userId))
  },
  /** Removes the storage of a recipe for every account, when the owner removes the recipe. */
  async removeRecipe(recipeId: string) {
    const stored = await listRawItems<RecipeStorageRecord>(records, `${recipeId}:`)
    await Promise.all(stored.map(([key]) => records.removeItem(key)))
  },
  /** Deletes every record. Only deleting all data uses it. */
  async clear() {
    await records.clear()
  },
}
