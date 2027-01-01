import { normalizeKey, prefixStorage } from 'unstorage'

import { storage } from '../storage'
import { KEPT_ENTRIES } from './recipe-history.repo'

/** The code of a step at one time. */
export interface RecipeLocalVersion {
  /** A module whose default export does the step. */
  code: string
  /** The sentence of `locals` that the code was written for. */
  sentence: string
  /** Why the code does not do the step, for example what the owner noticed. The character reads it at the next run. */
  problem?: string
  savedAt: number
}

/**
 * The code that one step of a recipe runs on this computer, for example the command that plays a sound here. The owner
 * confirmed a run of it, so it stays on the device: no account sync, recipe file, signature, or backup holds it.
 */
export interface RecipeLocal extends RecipeLocalVersion {
  recipeId: string
  /** The name of the step in `locals` of the module. */
  name: string
  /** The code of before, the newest first. */
  earlier?: RecipeLocalVersion[]
}

/** Whether the code does the step that `sentence` of the recipe describes now. */
export function fitsStep(local: RecipeLocalVersion, sentence: string) {
  return !local.problem && local.sentence === sentence
}

const records = prefixStorage(storage, 'recipe-locals')

/** The recipe comes first, so its prefix finds every step. unstorage reads `/` in a key as `:`, so the key uses `:`. */
const keyOf = (recipeId: string, name: string) => normalizeKey(`${recipeId}:${encodeURIComponent(name)}`)

/** The steps of each recipe on this computer. `recipesRepo` deletes the steps of a recipe together with the recipe. */
export const recipeLocalsRepo = {
  keys(recipeId: string) {
    return records.getKeys(recipeId)
  },
  async list(recipeId: string): Promise<RecipeLocal[]> {
    const locals = await Promise.all((await this.keys(recipeId)).map(key => records.getItemRaw<RecipeLocal>(key)))
    return locals.filter(local => local != null)
  },
  get(recipeId: string, name: string) {
    return records.getItemRaw<RecipeLocal>(keyOf(recipeId, name))
  },
  async set(local: RecipeLocal) {
    await records.setItemRaw(keyOf(local.recipeId, local.name), local)
  },
  /** Gives a step other code, and keeps the code of before. A version that comes back leaves the earlier ones. */
  async replace(recipeId: string, name: string, next: RecipeLocalVersion) {
    const before = await this.get(recipeId, name)
    const earlier = before ? [{ code: before.code, sentence: before.sentence, problem: before.problem, savedAt: before.savedAt }, ...before.earlier ?? []] : []
    await this.set({ ...next, recipeId, name, earlier: earlier.filter(version => version.code !== next.code).slice(0, KEPT_ENTRIES) })
  },
  async remove(recipeId: string, name: string) {
    await records.removeItem(keyOf(recipeId, name))
  },
}
