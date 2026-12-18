import type { Recipe, RecipeContent } from '@proj-airi/core-agent'

import { isEqual } from 'es-toolkit'
import { prefixStorage } from 'unstorage'

import { changedKeys, declaredPermissions, RECIPE_CONTENT_KEYS, recipeContentOf } from '../../libs/recipe-content'
import { listRawItems, storage } from '../storage'

/** One recipe, its place in the list, and when it was added and last changed. */
export interface RecipeRecord {
  id: string
  recipe: Recipe
  /** The place in the list. A new recipe goes after every stored one. */
  order: number
  createdAt: number
  updatedAt: number
}

/** A removed recipe stays as a tombstone with the time of the removal, so a later sync can remove it on other devices. */
interface RecipeTombstone {
  id: string
  updatedAt: number
  deleted: true
}

type StoredRecipe = RecipeRecord | RecipeTombstone

/** The changes of the account sync for the recipes of this device. See `libs/recipe-sync`. */
export interface SyncedRecipeChanges {
  /** The complete record of each recipe that takes the account version. */
  upserts: RecipeRecord[]
  /** The recipes that another device removed. */
  removals: string[]
  /** The local recipes that lost a conflict, as new records with their own id, with the id of the recipe they copy. */
  copies: Array<{ of: string, record: RecipeRecord }>
}

/** What an approval did: it moved the recipe, the recipe is gone, or another write changed the record after its card showed. */
export type RecipeAcceptResult = 'accepted' | 'gone' | 'stale'

/** What a save of the edit page did: it saved every field, it saved all but the session lanes, or the recipe is gone. */
export type RecipeEditResult = 'saved' | 'lanes-left' | 'gone'

/** The code and the session lanes that the edit page showed when its edits began. */
export interface RecipeShown {
  module: string | undefined
  lanes: Recipe['keepsSessionMode']
}

/** What a recipe does, as a new version starts from it. The version keeps the capabilities, and the grants stay on the recipe. */
function contentOf(recipe: Recipe): RecipeContent {
  const content = recipeContentOf(recipe)
  return { ...content, permissions: declaredPermissions(content.permissions) }
}

const records = prefixStorage(storage, 'recipes')

/**
 * Runs one write. Every write of every window takes this lock, so a write that reads the stored records sees every
 * write before it, and no other write lands between its read and its save.
 */
function write<T>(run: () => Promise<T>) {
  return navigator.locks.request('airi:recipes', run)
}

/** A recipe from the editor can hold reactive arrays that IndexedDB cannot clone, so each record goes in as a JSON copy. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

async function storedRecipes() {
  return (await listRawItems<StoredRecipe>(records, '')).map(([, record]) => record)
}

/** The recipes on this device, one record for each recipe, keyed by the recipe id. */
export const recipesRepo = {
  /** The recipes that are not removed, in list order. */
  async list() {
    return (await storedRecipes())
      .filter((record): record is RecipeRecord => !('deleted' in record))
      .sort((left, right) => left.order - right.order)
  },
  /**
   * The ids of the removed recipes and the time of each removal. The account sync sends a removal only for these
   * records.
   */
  async listRemoved() {
    return new Map((await storedRecipes())
      .filter((record): record is RecipeTombstone => 'deleted' in record)
      .map(record => [record.id, record.updatedAt]))
  },
  /**
   * Writes the changes of the account sync in one write. `seen` holds the `updatedAt` of each record, live or removed,
   * that the sync compared. A record that another write changed since then stays as it is, and its id is in the result,
   * so the next run compares it again.
   */
  async applySynced(changes: SyncedRecipeChanges, seen: ReadonlyMap<string, number>, updatedAt: number): Promise<string[]> {
    return write(async () => {
      const rejected: string[] = []
      const unchanged = async (id: string) => {
        const same = (await records.getItemRaw<StoredRecipe>(id))?.updatedAt === seen.get(id)
        if (!same)
          rejected.push(id)
        return same
      }
      for (const record of changes.upserts) {
        if (await unchanged(record.id))
          await records.setItemRaw<RecipeRecord>(record.id, plain({ ...record, updatedAt }))
      }
      for (const id of changes.removals) {
        if (await unchanged(id))
          await records.setItemRaw<RecipeTombstone>(id, { id, updatedAt, deleted: true })
      }
      // A recipe that stays as it is keeps its local content, so it needs no copy.
      const copies = changes.copies.filter(copy => !rejected.includes(copy.of))
      await Promise.all(copies.map(({ record }) => records.setItemRaw<RecipeRecord>(record.id, plain({ ...record, updatedAt }))))
      return rejected
    })
  },
  /** Adds recipes after every stored one, in the given order. */
  async add(recipes: Recipe[], createdAt: number) {
    await write(async () => {
      const last = (await storedRecipes()).reduce((max, record) => 'deleted' in record ? max : Math.max(max, record.order), 0)
      await Promise.all(recipes.map((recipe, index) => records.setItemRaw<RecipeRecord>(recipe.id, plain({
        id: recipe.id,
        recipe,
        order: last + 1 + index,
        createdAt,
        updatedAt: createdAt,
      }))))
    })
  },
  /**
   * Changes some fields of one recipe on its stored record. The fields that `fields` does not name keep their stored
   * values, also when a window has not read the last change yet. A removed recipe stays removed.
   * Resolves to whether the recipe changed.
   */
  async change(id: string, fields: Partial<Recipe>, updatedAt: number) {
    return write(async () => {
      const stored = await records.getItemRaw<StoredRecipe>(id)
      if (!stored || 'deleted' in stored)
        return false
      await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: { ...stored.recipe, ...fields }, updatedAt }))
      return true
    })
  },
  /**
   * Stores the fields that the owner changed on the edit page, in one write. The lanes that keep the mode of a session
   * hold for the code that they were set on. A save that sets the lanes while the stored code differs from the code
   * that the page showed saves every other field, keeps the lanes as they are, and says `lanes-left`, so the owner sets
   * them on the new code. A save that changes the code keeps the stored lanes only when the page showed them, because
   * lanes that another window set meanwhile were for the old code. A removed recipe stays removed, and the result says
   * `gone`.
   */
  async edit(id: string, fields: Partial<Recipe>, shown: RecipeShown, updatedAt: number): Promise<RecipeEditResult> {
    return write(async () => {
      const stored = await records.getItemRaw<StoredRecipe>(id)
      if (!stored || 'deleted' in stored)
        return 'gone'
      const storedCode = stored.recipe.module ?? ''
      const { keepsSessionMode: _lanes, ...rest } = fields
      if ('keepsSessionMode' in fields && storedCode !== (shown.module ?? '')) {
        await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: { ...stored.recipe, ...rest }, updatedAt }))
        return 'lanes-left'
      }
      const next: Recipe = { ...stored.recipe, ...fields }
      const codeChanges = 'module' in fields && (fields.module ?? '') !== storedCode
      const lanesMoved = !isEqual([...stored.recipe.keepsSessionMode ?? []].sort(), [...shown.lanes ?? []].sort())
      if (codeChanges && !('keepsSessionMode' in fields) && lanesMoved)
        delete next.keepsSessionMode
      await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: next, updatedAt }))
      return 'saved'
    })
  },
  /**
   * Stores a change of a recipe that waits for the owner, in one write, so two windows never write a change from what
   * they read before. A recipe that waits for approval takes the change in place. An approved recipe runs on as it is:
   * the change goes into the record that waits beside it, or into a new record `id` that names the recipe in `replaces`
   * and keeps in `base` the fields of the recipe when the change began. Only the fields in `fields` change, so a field
   * that the change leaves keeps what the owner wrote meanwhile. Resolves to the record that took the change, or
   * `undefined` when the recipe is gone.
   */
  async proposeChange(targetId: string, fields: Partial<RecipeContent>, id: string, updatedAt: number): Promise<RecipeRecord | undefined> {
    return write(async () => {
      const live = (await storedRecipes()).filter((record): record is RecipeRecord => !('deleted' in record))
      const target = live.find(record => record.id === targetId)
      if (!target)
        return undefined
      const waiting = target.recipe.approved ? live.find(record => record.recipe.replaces === targetId) : target
      if (waiting) {
        const next = plain({ ...waiting, recipe: { ...waiting.recipe, ...fields }, updatedAt })
        await records.setItemRaw<RecipeRecord>(waiting.id, next)
        return next
      }
      const recipe: Recipe = { ...contentOf(target.recipe), ...fields, id, source: 'model', approved: false, enabled: false, replaces: targetId, base: contentOf(target.recipe) }
      const order = live.reduce((max, record) => Math.max(max, record.order), 0) + 1
      const record = plain<RecipeRecord>({ id, recipe, order, createdAt: updatedAt, updatedAt })
      await records.setItemRaw<RecipeRecord>(id, record)
      return record
    })
  },
  /**
   * Approves a recipe that waits, in one write, and turns it on. A change of an approved recipe moves into that recipe:
   * only the fields that the change changed since its `base`, so a field that the owner changed meanwhile keeps the
   * value of the owner. The record of the change goes, and the recipe keeps its id, switch, and source. A capability
   * keeps the grant of the owner while its kind and purpose stay the same. `shown` is the content that the owner saw
   * when approving, in a card or on a page. A record that another write changed since then stays as it is, and the
   * result says `stale`. A grant changes no content, so it never makes the record stale.
   */
  async accept(id: string, shown: RecipeContent, updatedAt: number): Promise<RecipeAcceptResult> {
    return write(async () => {
      const stored = await records.getItemRaw<StoredRecipe>(id)
      if (!stored || 'deleted' in stored)
        return 'gone'
      if (changedKeys(shown, stored.recipe).length > 0)
        return 'stale'
      const target = stored.recipe.replaces ? await records.getItemRaw<StoredRecipe>(stored.recipe.replaces) : undefined
      if (!target || 'deleted' in target) {
        // A proposal, or a change whose recipe the owner removed meanwhile, becomes a recipe of its own.
        const { replaces: _replaces, base: _base, ...recipe } = stored.recipe
        await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: { ...recipe, approved: true, enabled: true }, updatedAt }))
        return 'accepted'
      }
      const moved = RECIPE_CONTENT_KEYS.filter(key => !isEqual(stored.recipe[key], stored.recipe.base?.[key]))
      const next: Recipe = { ...target.recipe, ...Object.fromEntries(moved.map(key => [key, stored.recipe[key]])) }
      // The owner let the cards of this code keep the mode of a session. New code has to earn that again.
      if (moved.includes('module'))
        delete next.keepsSessionMode
      if (moved.includes('permissions')) {
        const granted = new Set(target.recipe.permissions?.filter(permission => permission.allowed).map(permission => `${permission.kind}\n${permission.purpose}`))
        next.permissions = stored.recipe.permissions?.map(({ kind, purpose, allowed }) => ({ kind, purpose, ...(allowed || granted.has(`${kind}\n${purpose}`) ? { allowed: true } : {}) }))
      }
      await records.setItemRaw<RecipeRecord>(target.id, plain({ ...target, recipe: next, updatedAt }))
      await records.setItemRaw<RecipeTombstone>(id, { id, updatedAt, deleted: true })
      return 'accepted'
    })
  },
  /** Replaces each recipe with a tombstone. */
  async remove(ids: string[], updatedAt: number) {
    await write(() => Promise.all(ids.map(id => records.setItemRaw<RecipeTombstone>(id, { id, updatedAt, deleted: true }))))
  },
  /** Deletes every record, tombstones too. Only deleting all data uses it. */
  async clear() {
    await write(() => records.clear())
  },
}
