import type { Recipe, RecipeContent, RecipePermission } from '@proj-airi/core-agent'

import { MODEL_DECIDES_STEPS } from '@proj-airi/core-agent'
import { isEqual } from 'es-toolkit'
import { prefixStorage } from 'unstorage'

import { changedKeys, decisionTargetsOf, declaredPermissions, RECIPE_CONTENT_KEYS, recipeContentOf } from '../../libs/recipe-content'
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

/**
 * Adds to `ownerTargets` of a change that waits each target that the owner added to its decision on the edit page, with
 * `before` as the change before the edit. A target that the change carried from the recipe stays out, so the approval
 * writes it only while the recipe still leads to it. A target that the decision no longer has leaves the list.
 */
function withOwnerTargets(change: Recipe, before: Recipe) {
  const targets = decisionTargetsOf(change.decision)
  const earlier = decisionTargetsOf(before.decision)
  const owned = [...new Set([...before.ownerTargets ?? [], ...[...targets].filter(id => !earlier.has(id))])].filter(id => targets.has(id))
  if (owned.length)
    change.ownerTargets = owned
  else
    delete change.ownerTargets
}

/** Sets the session lanes of `recipe`. A recipe without lanes keeps no field for them. */
function withLanes(recipe: Recipe, lanes: Recipe['keepsSessionMode']) {
  if (lanes?.length)
    recipe.keepsSessionMode = lanes
  else
    delete recipe.keepsSessionMode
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
   * Gives `decides` to each record that says the mode only by its steps, in one write: a recipe, a change that waits, or
   * the `base` of a change whose steps are `MODEL_DECIDES_STEPS` and which has no decision. A manual never has that text,
   * so the record means the mode that Settings showed for it. Resolves to whether a record changed.
   */
  async markModelSteps(updatedAt: number) {
    // NOTICE:
    // An app of an earlier version stores the mode that lets the model decide each run only as these steps, and Settings
    // read it from the text. The tools and Settings now read `decides`, so such a record has to get the field.
    // Another device of the owner with an earlier app still writes that form, and the account sync brings it here, so the
    // store runs this on each load, not once.
    // Source: the proposal prompt of `builtIn_proposeRecipe` in earlier versions wrote `MODEL_DECIDES_STEPS` as the steps.
    // Remove it when no supported app writes the mode without `decides`, and the stored recipes of the owner loaded once.
    const unmarked = (content: RecipeContent | undefined) => content !== undefined && !content.decides && !content.decision && content.instructions === MODEL_DECIDES_STEPS
    const marks = (record: StoredRecipe): record is RecipeRecord => !('deleted' in record) && (unmarked(record.recipe) || unmarked(record.recipe.base))
    if (!(await storedRecipes()).some(marks))
      return false
    return write(async () => {
      const marked = (await storedRecipes()).filter(marks)
      const withDecides = <T extends RecipeContent>(content: T): T => unmarked(content) ? { ...content, decides: true } : content
      await Promise.all(marked.map(record => records.setItemRaw<RecipeRecord>(record.id, plain({
        ...record,
        recipe: { ...withDecides(record.recipe), ...(record.recipe.base ? { base: withDecides(record.recipe.base) } : {}) },
        updatedAt,
      }))))
      return marked.length > 0
    })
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
   * Stores the fields that the owner changed on the edit page, in one write. The lanes in `fields` are what the page
   * showed with the code `shownModule`, so they hold only when the recipe keeps that code. Otherwise every other field
   * saves, the lanes follow `lanesFor`, and the result says `lanes-left`, so the owner sets them on the code that the
   * recipe has. The switches in `grants` set the capabilities that the page showed (see `withGrants`). A removed recipe
   * stays removed, and the result says `gone`. On a change that waits, a target that the owner adds to its decision
   * joins `ownerTargets`, so the approval writes it.
   */
  async edit(id: string, fields: Partial<Omit<Recipe, 'permissions'>>, shownModule: string | undefined, grants: readonly RecipeGrant[], updatedAt: number): Promise<RecipeEditResult> {
    return write(async () => {
      const stored = await records.getItemRaw<StoredRecipe>(id)
      if (!stored || 'deleted' in stored)
        return 'gone'
      const { keepsSessionMode, ...rest } = fields
      const next: Recipe = { ...stored.recipe, ...rest }
      if (next.replaces && 'decision' in fields)
        withOwnerTargets(next, stored.recipe)
      withGrants(next, grants)
      const sets = 'keepsSessionMode' in fields
      const holds = sets && sameCode(shownModule, next.module)
      withLanes(next, holds ? keepsSessionMode : lanesFor(stored.recipe, next.module))
      await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: next, updatedAt }))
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
      await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: next, updatedAt }))
      return 'granted'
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
   * result says `stale`. A grant changes no content, so it never makes the record stale. A change of a decision also
   * says `stale` when it leads to a recipe that neither the recipe now nor the owner on the change leads to, for example
   * a target that the owner removed from the recipe meanwhile.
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
        const { replaces: _replaces, base: _base, ownerTargets: _ownerTargets, ...recipe } = stored.recipe
        await records.setItemRaw<RecipeRecord>(id, plain({ ...stored, recipe: { ...recipe, approved: true, enabled: true }, updatedAt }))
        return 'accepted'
      }
      const moved = RECIPE_CONTENT_KEYS.filter(key => !isEqual(stored.recipe[key], stored.recipe.base?.[key]))
      // Only the owner adds a target to a decision, so a target that the owner removed since stays removed.
      if (moved.includes('decision')) {
        const allowed = new Set([...decisionTargetsOf(target.recipe.decision), ...stored.recipe.ownerTargets ?? []])
        if ([...decisionTargetsOf(stored.recipe.decision)].some(id => !allowed.has(id)))
          return 'stale'
      }
      const next: Recipe = { ...target.recipe, ...Object.fromEntries(moved.map(key => [key, stored.recipe[key]])) }
      withLanes(next, lanesFor(target.recipe, next.module))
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
