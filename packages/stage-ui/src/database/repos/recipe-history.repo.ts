import type { Recipe, RecipeContent } from '@proj-airi/core-agent'

import { normalizeKey, prefixStorage } from 'unstorage'

import { changedKeys } from '../../libs/recipe-content'
import { storage } from '../storage'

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
const keyOf = (recipeId: string, at: number) => normalizeKey(`${recipeId}:${at}`)
const timeOf = (key: string) => Number(key.slice(key.lastIndexOf(':') + 1))

/** The entries that a write of the recipes adds and removes, by key. */
export interface RecipeHistoryChanges {
  added: Map<string, RecipeHistoryEntry>
  removed: string[]
}

/**
 * What each approved recipe did over time. It stays on the device, and account sync does not carry it.
 *
 * This repository reads the entries and works out their changes. `recipesRepo` writes the changes, in the transaction of
 * the recipes that they record.
 */
export const recipeHistoryRepo = {
  /** The keys of the entries of a recipe, the oldest first. */
  async keys(recipeId: string) {
    return (await records.getKeys(recipeId)).sort((left, right) => timeOf(left) - timeOf(right))
  },
  /** The entries of a recipe, the newest first. */
  async list(recipeId: string): Promise<RecipeHistoryEntry[]> {
    const entries = await Promise.all((await this.keys(recipeId)).map(key => records.getItemRaw<RecipeHistoryEntry>(key)))
    return entries.filter(entry => entry != null).reverse()
  },
  /**
   * The changes that add the entries of one recipe in their order. An entry with the content of the one before it adds
   * nothing. A switch, a grant, and a place in the list are no content.
   */
  async additions(recipeId: string, entries: readonly RecipeHistoryEntry[]): Promise<RecipeHistoryChanges> {
    const added = new Map<string, RecipeHistoryEntry>()
    if (!entries.length)
      return { added, removed: [] }
    const keys = await this.keys(recipeId)
    const last = keys.at(-1)
    let newest = last === undefined ? null : await records.getItemRaw<RecipeHistoryEntry>(last)
    for (const entry of entries) {
      if (newest && changedKeys(newest.content, entry.content).length === 0)
        continue
      // The clock of a device can go back, and two writes can share a millisecond. The order of the entries holds.
      newest = { ...entry, at: newest ? Math.max(entry.at, newest.at + 1) : entry.at }
      added.set(keyOf(recipeId, newest.at), newest)
    }
    const overflow = keys.length + added.size - KEPT_ENTRIES
    return { added, removed: overflow > 0 ? keys.slice(0, overflow) : [] }
  },
}
