import type { Recipe, RecipeContent, RecipePermission } from '@proj-airi/core-agent'

import type { RecipeHistoryEntry } from './recipe-history.repo'

import { isEqual } from 'es-toolkit'
import { prefixStorage } from 'unstorage'

import { changedKeys, declaredPermissions, RECIPE_CONTENT_KEYS, recipeContentOf, recipeNameKeyOf, recipeNamesOf, recipeWithName, sharedRecipeNamesOf, uniqueRecipeName } from '../../libs/recipe-content'
import { listRawItems, storage } from '../storage'
import { recipeHistoryRepo } from './recipe-history.repo'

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

/** What an add of the owner did: it stored the recipe, or another recipe has its name and nothing changed. */
export type RecipeAddResult = 'added' | 'name-taken'

/**
 * What an approval did. `accepted`: the recipe runs with it. `gone`: the record that waits is gone. `stale`: another write
 * changed the record after its card showed. `name-taken`: another recipe has the new name. After `stale` and
 * `name-taken` the record still waits, and a new change of its recipe goes into it. A change whose recipe is gone takes
 * no new change, so a new proposal replaces it.
 */
export type RecipeAcceptResult = 'accepted' | 'gone' | 'stale' | 'name-taken'

/**
 * What a save of the edit page did: it saved every field, it saved all but the session lanes, the recipe is gone, or
 * another recipe has the new name and nothing changed.
 */
export type RecipeEditResult = 'saved' | 'lanes-left' | 'gone' | 'name-taken'

/** The history of a recipe. */
export interface RecipeHistory {
  /** The newest entry first. It is what the recipe does now. */
  entries: RecipeHistoryEntry[]
  /** The change of the recipe that waits for the owner. */
  waiting?: RecipeRecord
}

/**
 * What a return to an entry of the history did: the recipe does what the entry says, the recipe or the entry is gone, or
 * another recipe has the name of the entry and nothing changed.
 */
export type RecipeRestoreResult = 'restored' | 'gone' | 'name-taken'

function sameCode(one: string | undefined, other: string | undefined) {
  return (one ?? '') === (other ?? '')
}

/**
 * The session lanes that a recipe keeps when a write leaves it with the code `module`. The owner set the lanes for the
 * code that the page showed, so they hold while the code stays, and new code starts without them. The edit page and
 * an approval both write through it.
 */
function lanesFor(stored: Recipe, module: string | undefined): Recipe['keepsSessionMode'] {
  return sameCode(stored.module, module) ? stored.keepsSessionMode : undefined
}

/** A switch of a capability as the owner saw it: its kind, the purpose that the page showed, and the choice. */
export interface RecipeGrant {
  kind: RecipePermission['kind']
  purpose: string
  allowed: boolean
}

/** What a change of switches did: it set every switch, the recipe declares another purpose now, or the recipe is gone. */
export type RecipeGrantResult = 'granted' | 'stale' | 'gone'

/**
 * Sets the switches `grants` on the capabilities that `recipe` declares, in the write that holds the record. A switch
 * holds only for the purpose that the owner saw, so a switch whose kind and purpose the recipe no longer declares
 * changes nothing. It returns whether every switch found its capability.
 */
function withGrants(recipe: Recipe, grants: readonly RecipeGrant[]) {
  const sameAs = (grant: RecipeGrant) => (permission: RecipePermission) => permission.kind === grant.kind && permission.purpose === grant.purpose
  recipe.permissions = recipe.permissions?.map((permission) => {
    const grant = grants.find(entry => sameAs(entry)(permission))
    return grant ? { kind: permission.kind, purpose: permission.purpose, ...(grant.allowed ? { allowed: true } : {}) } : permission
  })
  return grants.every(grant => recipe.permissions?.some(sameAs(grant)))
}

/** Sets the session lanes of `recipe`. A recipe without lanes keeps no field for them. */
function withLanes(recipe: Recipe, lanes: Recipe['keepsSessionMode']) {
  if (lanes?.length)
    recipe.keepsSessionMode = lanes
  else
    delete recipe.keepsSessionMode
}

/**
 * The capabilities that a recipe declares now, each with the grant of the owner while its kind and purpose are the ones
 * that `before` had.
 */
function permissionsWithGrants(permissions: readonly RecipePermission[] | undefined, before: Recipe): Recipe['permissions'] {
  const granted = new Set(before.permissions?.filter(permission => permission.allowed).map(permission => `${permission.kind}\n${permission.purpose}`))
  return permissions?.map(({ kind, purpose, allowed }) => ({ kind, purpose, ...(allowed || granted.has(`${kind}\n${purpose}`) ? { allowed: true } : {}) }))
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

/** Who changed a recipe, as its history shows it. See `RecipeHistoryEntry`. */
type RecipeChangeOrigin = Pick<RecipeHistoryEntry, 'source' | 'restored'>

/** Keeps in the history what an approved recipe does. A recipe that waits for approval never ran, so it has no history. */
async function remember({ id, recipe, updatedAt }: RecipeRecord, origin: RecipeChangeOrigin = {}) {
  if (recipe.approved)
    await recipeHistoryRepo.append({ recipeId: id, at: updatedAt, ...origin, content: contentOf(recipe) })
}

/**
 * Stores a live record, and its content in the history. Every write of a recipe goes through it, inside `write`.
 *
 * `before` is the record that the write replaces. The history takes its content first, because a recipe can be older than
 * its history, and an earlier version of the app changes a recipe without it.
 */
async function save(record: RecipeRecord, before?: RecipeRecord, origin?: RecipeChangeOrigin) {
  if (before)
    await remember(before)
  await records.setItemRaw<RecipeRecord>(record.id, plain(record))
  await remember(record, origin)
}

/** Replaces a record with its tombstone. The history of a recipe goes with it. */
async function bury(id: string, updatedAt: number) {
  await records.setItemRaw<RecipeTombstone>(id, { id, updatedAt, deleted: true })
  await recipeHistoryRepo.removeRecipe(id)
}

async function storedRecipes() {
  return (await listRawItems<StoredRecipe>(records, '')).map(([, record]) => record)
}

/**
 * The recipes of `stored` that share a name with a recipe that came before them, each with its new name (see
 * `sharedRecipeNamesOf`). The first recipe of a name keeps it: the one made first, then the one first in the list. A
 * change that waits carries the name of its recipe, so it is no recipe here.
 */
function sharedNamesOf(stored: readonly StoredRecipe[]) {
  const live = stored
    .filter((record): record is RecipeRecord => !('deleted' in record) && !record.recipe.replaces)
    .sort((left, right) => left.createdAt - right.createdAt || left.order - right.order || left.id.localeCompare(right.id))
  const renames = sharedRecipeNamesOf(live.map(record => record.recipe))
  return live.flatMap(record => renames.has(record.recipe.id) ? [{ record, name: renames.get(record.recipe.id)! }] : [])
}

/** The recipe of `stored` other than `self` that has the name `name` (see `recipeWithName`). */
function nameHolderOf(stored: readonly StoredRecipe[], name: string, self: string) {
  return recipeWithName(name, stored.flatMap(record => 'deleted' in record ? [] : [record.recipe]), self)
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
   * Gives each recipe a name that no other recipe has, in one write (see `sharedNamesOf`). The pages, the tools, and an
   * approval keep names apart, but names also come from the account sync, a conflict copy that keeps the name of its
   * source, a restored backup, and an app of an earlier version, so the store runs this on each load with the records
   * that it read. Only a shared name in them starts the write, which reads the records again. Resolves to whether `read`
   * had a shared name, so the store reads again: another window can write the new names first, and then this write
   * finds nothing to change.
   */
  async renameSharedNames(read: readonly StoredRecipe[], updatedAt: number) {
    if (!sharedNamesOf(read).length)
      return false
    await write(async () => {
      const renames = sharedNamesOf(await storedRecipes())
      await Promise.all(renames.map(({ record, name }) => save({ ...record, recipe: { ...record.recipe, name }, updatedAt }, record)))
    })
    return true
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
      const stored = new Map((await storedRecipes()).map(record => [record.id, record]))
      const unchanged = (id: string) => {
        const same = stored.get(id)?.updatedAt === seen.get(id)
        if (!same)
          rejected.push(id)
        return same
      }
      for (const record of changes.upserts) {
        const before = stored.get(record.id)
        if (unchanged(record.id))
          await save({ ...record, updatedAt }, before && !('deleted' in before) ? before : undefined, { source: 'device' })
      }
      for (const id of changes.removals) {
        if (unchanged(id))
          await bury(id, updatedAt)
      }
      // A recipe that stays as it is keeps its local content, so it needs no copy.
      const copies = changes.copies.filter(copy => !rejected.includes(copy.of))
      await Promise.all(copies.map(({ record }) => save({ ...record, updatedAt })))
      return rejected
    })
  },
  /**
   * Adds recipes after every stored one, in the given order, in one write. Each recipe takes its name here, against the
   * stored records and the recipes before it: when another recipe has the name, nothing is stored and the result says
   * `name-taken`. With `freeNames`, a recipe takes the next free name instead (see `uniqueRecipeName`), as a recipe
   * file does. Resolves to the recipes as stored.
   */
  async add(recipes: Recipe[], createdAt: number, options: { freeNames?: boolean } = {}): Promise<Recipe[] | 'name-taken'> {
    return write(async () => {
      const stored = await storedRecipes()
      const taken = recipeNamesOf(stored.flatMap(record => 'deleted' in record ? [] : [record.recipe]))
      const named: Recipe[] = []
      for (const recipe of recipes) {
        const name = options.freeNames ? uniqueRecipeName(recipe.name, taken) : recipe.name
        if (taken.has(recipeNameKeyOf(name)))
          return 'name-taken'
        taken.add(recipeNameKeyOf(name))
        named.push({ ...recipe, name })
      }
      const last = stored.reduce((max, record) => 'deleted' in record ? max : Math.max(max, record.order), 0)
      await Promise.all(named.map((recipe, index) => save({ id: recipe.id, recipe, order: last + 1 + index, createdAt, updatedAt: createdAt }, undefined, { source: recipe.source })))
      return named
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
      await save({ ...stored, recipe: { ...stored.recipe, ...fields }, updatedAt }, stored, { source: stored.recipe.source })
      return true
    })
  },
  /**
   * Stores the fields that the owner changed on the edit page, in one write. The lanes in `fields` are what the page
   * showed with the code `shownModule`, so they hold only when the recipe keeps that code. Otherwise every other field
   * saves, the lanes follow `lanesFor`, and the result says `lanes-left`, so the owner sets them on the code that the
   * recipe has. The switches in `grants` set the capabilities that the page showed (see `withGrants`). A removed recipe
   * stays removed, and the result says `gone`. When another recipe has the new name, nothing changes, and the result says
   * `name-taken`.
   */
  async edit(id: string, fields: Partial<Omit<Recipe, 'permissions'>>, shownModule: string | undefined, grants: readonly RecipeGrant[], updatedAt: number): Promise<RecipeEditResult> {
    return write(async () => {
      const all = await storedRecipes()
      const stored = all.find(record => record.id === id)
      if (!stored || 'deleted' in stored)
        return 'gone'
      const { keepsSessionMode, ...rest } = fields
      const next: Recipe = { ...stored.recipe, ...rest }
      // A change that waits carries the name of its recipe, so that recipe has the name of the change and takes no conflict.
      if (next.name !== stored.recipe.name && nameHolderOf(all, next.name, stored.recipe.replaces ?? id))
        return 'name-taken'
      withGrants(next, grants)
      const sets = 'keepsSessionMode' in fields
      const holds = sets && sameCode(shownModule, next.module)
      withLanes(next, holds ? keepsSessionMode : lanesFor(stored.recipe, next.module))
      await save({ ...stored, recipe: next, updatedAt }, stored, { source: 'user' })
      return sets && !holds ? 'lanes-left' : 'saved'
    })
  },
  /**
   * Sets switches of capabilities as the owner saw them, in one write. When a switch finds no capability with its kind
   * and purpose, nothing changes, and the result says `stale`, so the page shows the purpose of now.
   */
  async grant(id: string, grants: readonly RecipeGrant[], updatedAt: number): Promise<RecipeGrantResult> {
    return write(async () => {
      const stored = await records.getItemRaw<StoredRecipe>(id)
      if (!stored || 'deleted' in stored)
        return 'gone'
      const next: Recipe = { ...stored.recipe }
      if (!withGrants(next, grants))
        return 'stale'
      await save({ ...stored, recipe: next, updatedAt }, stored)
      return 'granted'
    })
  },
  /**
   * Stores a change of a recipe that waits for the owner, in one write, so two windows never write a change from what
   * they read before. A recipe that waits for approval takes the change in place. An approved recipe runs on as it is:
   * the change goes into the record that waits beside it, or into a new record `id` that names the recipe in `replaces`
   * and keeps in `base` the fields of the recipe when the change began. Only the fields in `fields` change, so a field
   * that the change leaves keeps what the owner wrote meanwhile. Resolves to the record that took the change,
   * `undefined` when the recipe is gone, or `name-taken` when a recipe that waits for approval takes a name that another
   * recipe has, and then nothing changes.
   */
  async proposeChange(targetId: string, fields: Partial<RecipeContent>, id: string, updatedAt: number): Promise<RecipeRecord | undefined | 'name-taken'> {
    return write(async () => {
      const live = (await storedRecipes()).filter((record): record is RecipeRecord => !('deleted' in record))
      const target = live.find(record => record.id === targetId)
      if (!target)
        return undefined
      const waiting = target.recipe.approved ? live.find(record => record.recipe.replaces === targetId) : target
      if (waiting) {
        const next = plain({ ...waiting, recipe: { ...waiting.recipe, ...fields }, updatedAt })
        // A recipe that waits for its first approval has its name already, so a new name takes the check of an edit. A
        // change of an approved recipe carries the name of that recipe, and its approval checks the name.
        if (!next.recipe.replaces && next.recipe.name !== waiting.recipe.name && nameHolderOf(live, next.recipe.name, waiting.id))
          return 'name-taken'
        await save(next, waiting)
        return next
      }
      const recipe: Recipe = { ...contentOf(target.recipe), ...fields, id, source: 'model', approved: false, enabled: false, replaces: targetId, base: contentOf(target.recipe) }
      const order = live.reduce((max, record) => Math.max(max, record.order), 0) + 1
      const record = plain<RecipeRecord>({ id, recipe, order, createdAt: updatedAt, updatedAt })
      await save(record)
      return record
    })
  },
  /**
   * Approves a recipe that waits, in one write, and turns it on. A change of an approved recipe moves into that recipe:
   * only the fields that the change changed since its `base`, so a field that the owner changed meanwhile keeps the
   * value of the owner. The record of the change goes, and the recipe keeps its id, switch, and source. A capability
   * keeps the grant of the owner while its kind and purpose stay the same. `shown` is the content that the owner saw
   * when approving, in a card or on a page. A record that another write changed since then stays as it is, and the
   * result says `stale`. A grant changes no content, so it never makes the record stale. When another recipe took the new
   * name meanwhile, for example on the edit page, the record also stays as it is, and the result says `name-taken`.
   */
  async accept(id: string, shown: RecipeContent, updatedAt: number): Promise<RecipeAcceptResult> {
    return write(async () => {
      const all = await storedRecipes()
      const stored = all.find(record => record.id === id)
      if (!stored || 'deleted' in stored)
        return 'gone'
      if (changedKeys(shown, stored.recipe).length > 0)
        return 'stale'
      const target = stored.recipe.replaces ? all.find(record => record.id === stored.recipe.replaces) : undefined
      if (!target || 'deleted' in target) {
        // A proposal, or a change whose recipe the owner removed meanwhile, becomes a recipe of its own.
        if (nameHolderOf(all, stored.recipe.name, id))
          return 'name-taken'
        const { replaces: _replaces, base: _base, ...recipe } = stored.recipe
        await save({ ...stored, recipe: { ...recipe, approved: true, enabled: true }, updatedAt }, stored, { source: recipe.source })
        return 'accepted'
      }
      const moved = RECIPE_CONTENT_KEYS.filter(key => !isEqual(stored.recipe[key], stored.recipe.base?.[key]))
      const next: Recipe = { ...target.recipe, ...Object.fromEntries(moved.map(key => [key, stored.recipe[key]])) }
      // A change that keeps the name keeps a name that the recipe has, so only a new name can be taken.
      if (next.name !== target.recipe.name && nameHolderOf(all, next.name, target.id))
        return 'name-taken'
      withLanes(next, lanesFor(target.recipe, next.module))
      if (moved.includes('permissions'))
        next.permissions = permissionsWithGrants(stored.recipe.permissions, target.recipe)
      await save({ ...target, recipe: next, updatedAt }, target, { source: stored.recipe.source })
      await bury(id, updatedAt)
      return 'accepted'
    })
  },
  /**
   * Removes a recipe that waits for approval, in one write: a proposal or a change of the model that no call took. The
   * owner can approve it on the recipe page meanwhile, so the write reads it again, and a record that is approved or gone
   * stays as it is. Resolves to whether it removed the record.
   */
  async discard(id: string, updatedAt: number) {
    return write(async () => {
      const stored = await records.getItemRaw<StoredRecipe>(id)
      if (!stored || 'deleted' in stored || stored.recipe.approved)
        return false
      await bury(id, updatedAt)
      return true
    })
  },
  /**
   * What an approved recipe did over time, and the change that waits for approval, as one read. A recipe that is older
   * than its history takes its first entry here.
   */
  async history(id: string): Promise<RecipeHistory> {
    return write(async () => {
      const live = (await storedRecipes()).filter((record): record is RecipeRecord => !('deleted' in record))
      const stored = live.find(record => record.id === id)
      if (stored)
        await remember(stored)
      return { entries: await recipeHistoryRepo.list(id), waiting: live.find(record => record.recipe.replaces === id) }
    })
  },
  /**
   * Gives a recipe the content of its history entry `at`, in one write, as a new entry. A capability keeps the grant of
   * the owner while its kind and purpose stay the same, and the session lanes hold while the code stays.
   */
  async restore(id: string, at: number, updatedAt: number): Promise<RecipeRestoreResult> {
    return write(async () => {
      const all = await storedRecipes()
      const stored = all.find(record => record.id === id)
      const entry = (await recipeHistoryRepo.list(id)).find(item => item.at === at)
      if (!stored || 'deleted' in stored || !entry)
        return 'gone'
      // `recipeContentOf` names each field, so a field that the entry lacks clears the one of now.
      const content = recipeContentOf(entry.content)
      if (content.name !== stored.recipe.name && nameHolderOf(all, content.name, id))
        return 'name-taken'
      const next: Recipe = { ...stored.recipe, ...content, permissions: permissionsWithGrants(content.permissions, stored.recipe) }
      withLanes(next, lanesFor(stored.recipe, next.module))
      await save({ ...stored, recipe: next, updatedAt }, stored, { source: 'restore', restored: at })
      return 'restored'
    })
  },
  /**
   * Replaces the recipes of this device with the ones of a backup, in one write and in the order of the backup. A recipe
   * that the backup lacks goes, with its history. Resolves to the ids of the recipes that went.
   */
  async replace(recipes: readonly Recipe[], updatedAt: number): Promise<string[]> {
    return write(async () => {
      const before = new Map((await storedRecipes()).flatMap(record => 'deleted' in record ? [] : [[record.id, record] as const]))
      const gone = [...before.keys()].filter(id => !recipes.some(recipe => recipe.id === id))
      await records.clear()
      await Promise.all(gone.map(id => recipeHistoryRepo.removeRecipe(id)))
      await Promise.all(recipes.map((recipe, index) => save({ id: recipe.id, recipe, order: index + 1, createdAt: before.get(recipe.id)?.createdAt ?? updatedAt, updatedAt }, before.get(recipe.id), { source: 'backup' })))
      return gone
    })
  },
  /** Replaces each recipe with a tombstone. */
  async remove(ids: string[], updatedAt: number) {
    await write(() => Promise.all(ids.map(id => bury(id, updatedAt))))
  },
  /** Deletes every record, tombstones too. Only deleting all data uses it. */
  async clear() {
    await write(async () => {
      await records.clear()
      await recipeHistoryRepo.clear()
    })
  },
}
