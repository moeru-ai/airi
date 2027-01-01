import { normalizeKey, prefixStorage } from 'unstorage'

import { storage } from '../storage'

/**
 * The code that one step of a recipe runs on this computer, for example the command that plays a sound here. The owner
 * approved it on this computer, so it stays on the device: no account sync, recipe file, or signature holds it.
 */
export interface RecipeLocal {
  recipeId: string
  /** The name of the step in `locals` of the module. */
  name: string
  /** A module whose default export does the step. */
  code: string
  /** What the code does, in the words that the owner read on its approval card. Absent when no model described it. */
  does?: string
  /** The sentence of `locals` that the code was written for. */
  sentence?: string
  /** Why the code does not do the step, for example what the owner noticed. The character reads it at the next run. */
  problem?: string
  savedAt: number
}

/**
 * Whether the code does the step that `sentence` of the recipe describes now. A signature puts what the code does in the
 * place of the sentence, so the code fits both.
 */
export function fitsStep(local: RecipeLocal, sentence: string) {
  return !local.problem && (local.sentence === sentence || local.does === sentence)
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
  async remove(recipeId: string, name: string) {
    await records.removeItem(keyOf(recipeId, name))
  },
}
