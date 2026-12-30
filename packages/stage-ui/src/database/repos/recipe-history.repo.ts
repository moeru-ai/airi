import type { Recipe, RecipeContent } from '@proj-airi/core-agent'

import { prefixStorage } from 'unstorage'

import { changedKeys } from '../../libs/recipe-content'
import { listRawItems, storage } from '../storage'

/**
 * Where the content of an entry came from:
 * - `user`, `model`, and `imported`: a change of the owner, of the character, or of a recipe file, as `Recipe.source`.
 * - `device`: the account sync brought it from another device.
 * - `backup`: a restored backup brought it.
 * - `restore`: the owner went back to an earlier entry.
 */
export type RecipeHistorySource = Recipe['source'] | 'device' | 'backup' | 'restore'

/** What a recipe did from one moment until its next entry. */
export interface RecipeHistoryEntry {
  recipeId: string
  /** When the recipe took the content, in milliseconds. No two entries of a recipe share it, so it names the entry. */
  at: number
  /** Absent when nothing tells who wrote the content, for example for a recipe that is older than its history. */
  source?: RecipeHistorySource
  /** For `restore`: the `at` of the entry whose content came back. */
  restored?: number
  content: RecipeContent
}

/** The entries that one recipe keeps. Past this count, the oldest one goes. */
const KEPT_ENTRIES = 50

const records = prefixStorage(storage, 'recipe-history')

/** The recipe comes first, so its prefix finds every entry. unstorage reads `/` in a key as `:`, so the key uses `:`. */
const keyOf = (recipeId: string, at: number) => `${recipeId}:${at}`

/** A recipe can hold reactive arrays that IndexedDB cannot clone, so each entry goes in as a JSON copy. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/** The entries of a recipe, the newest first. */
async function list(recipeId: string): Promise<RecipeHistoryEntry[]> {
  const stored = await listRawItems<RecipeHistoryEntry>(records, `${recipeId}:`)
  return stored.map(([, entry]) => entry).sort((left, right) => right.at - left.at)
}

/**
 * What each approved recipe did over time. It stays on the device, and account sync does not carry it.
 *
 * `recipesRepo` writes it under the lock of the recipes, with the change of the recipe that it records.
 */
export const recipeHistoryRepo = {
  list,
  /**
   * Adds an entry when its content differs from the newest one. A switch, a grant, and a place in the list are no
   * content, so they add nothing.
   */
  async append(entry: RecipeHistoryEntry) {
    const entries = await list(entry.recipeId)
    const newest = entries[0]
    if (newest && changedKeys(newest.content, entry.content).length === 0)
      return
    // The clock of a device can go back, and two writes can share a millisecond. The order of the entries holds.
    const at = newest ? Math.max(entry.at, newest.at + 1) : entry.at
    await records.setItemRaw<RecipeHistoryEntry>(keyOf(entry.recipeId, at), plain({ ...entry, at }))
    await Promise.all(entries.slice(KEPT_ENTRIES - 1).map(old => records.removeItem(keyOf(old.recipeId, old.at))))
  },
  async removeRecipe(recipeId: string) {
    const entries = await list(recipeId)
    await Promise.all(entries.map(entry => records.removeItem(keyOf(entry.recipeId, entry.at))))
  },
  /** Deletes every entry. Only deleting all data uses it. */
  async clear() {
    await records.clear()
  },
}
