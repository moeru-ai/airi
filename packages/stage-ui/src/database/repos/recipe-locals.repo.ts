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
  /** The character wrote the code, and the owner did not say yet that a run of it worked. */
  unconfirmed?: true
  savedAt: number
}

/**
 * The code that one step of a recipe runs on this computer. It stays on the device: no account sync, recipe file,
 * signature, or backup holds it.
 */
export interface RecipeLocal extends RecipeLocalVersion {
  recipeId: string
  /** The name of the step in `locals` of the module. */
  name: string
  /** The code of before, the newest first. */
  earlier?: RecipeLocalVersion[]
}

/** The code of a step at each time, the newest first. */
export const versionsOf = (local: RecipeLocal): RecipeLocalVersion[] => [local, ...local.earlier ?? []]

/**
 * The code that belongs to the step as `sentence` of the recipe describes it now. A recipe that goes back to an earlier
 * sentence gets the code of that time. Code with a `problem` does not run.
 */
export function versionFor(local: RecipeLocal, sentence: string) {
  return versionsOf(local).find(version => version.sentence === sentence)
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
    const earlier = before ? versionsOf(before).map(({ code, sentence, problem, unconfirmed, savedAt }) => ({ code, sentence, problem, unconfirmed, savedAt })) : []
    await this.set({ ...next, recipeId, name, earlier: earlier.filter(version => version.code !== next.code || version.sentence !== next.sentence).slice(0, KEPT_ENTRIES) })
  },
  /**
   * Changes what this computer knows about the code of a step for `sentence`, or about the version of it from `savedAt`.
   * False when it has no such code.
   */
  async mark(recipeId: string, name: string, { sentence, savedAt }: Pick<RecipeLocalVersion, 'sentence'> & { savedAt?: number }, marks: Pick<RecipeLocalVersion, 'problem' | 'unconfirmed'>) {
    const local = await this.get(recipeId, name)
    const version = local && versionsOf(local).find(entry => entry.sentence === sentence && (savedAt === undefined || entry.savedAt === savedAt))
    if (!local || !version)
      return false
    if (version === local)
      await this.set({ ...local, ...marks })
    else
      await this.set({ ...local, earlier: local.earlier?.map(entry => entry === version ? { ...entry, ...marks } : entry) })
    return true
  },
  async remove(recipeId: string, name: string) {
    await records.removeItem(keyOf(recipeId, name))
  },
}
