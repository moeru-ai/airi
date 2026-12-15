import type { Recipe, RecipePermission } from '@proj-airi/core-agent'

import type { RecipeAcceptResult, RecipeRecord } from '../database/repos/recipes.repo'

import { errorMessageFrom } from '@moeru/std'
import { usableRecipes } from '@proj-airi/core-agent'
import { useBroadcastChannel } from '@vueuse/core'
import { nanoid } from 'nanoid'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { recipesRepo } from '../database/repos/recipes.repo'
import { useRecipeStorageStore } from './recipe-storage'

export type { DecisionAction, Recipe, RecipeCard, RecipePermission } from '@proj-airi/core-agent'

/** The fields that the owner writes in the recipe editor. */
export type RecipeFields = Pick<Recipe, 'name' | 'description' | 'instructions' | 'decision' | 'keywords' | 'background' | 'module' | 'cards' | 'permissions'>

const LEGACY_RECIPES_STORAGE_KEY = 'recipes/custom'

// NOTICE:
// Up to v0.13.1 the recipes were in localStorage under `recipes/custom`, as one list.
// localStorage holds a few megabytes, and each change wrote the whole list. IndexedDB keeps one record for each recipe now.
// Move them once with their ids, in their order. The list had no times, so the move time is their creation time.
// The lock keeps two windows that start together from moving them twice.
// Removal condition: two releases after the release that moves them.
async function moveLegacyRecipes() {
  if (!globalThis.localStorage?.getItem(LEGACY_RECIPES_STORAGE_KEY))
    return
  await navigator.locks.request('airi:recipes-move', async () => {
    const stored = localStorage.getItem(LEGACY_RECIPES_STORAGE_KEY)
    if (!stored)
      return
    const legacy: Recipe[] = JSON.parse(stored)
    await recipesRepo.add(legacy, Date.now())
    localStorage.removeItem(LEGACY_RECIPES_STORAGE_KEY)
  })
}

/**
 * Recipes the owner keeps: the owner's own and model proposals.
 * IndexedDB keeps the recipes. After each change, the other windows read them again.
 *
 * Use when:
 * - A run decides which recipes it can use, or Settings > Memory lists them.
 *
 * Expects:
 * - Only the owner approves a recipe. A model proposal stays unapproved until then.
 *
 * Returns:
 * - All recipes, the usable ones, `ready` for the first read, and actions that change them.
 */
export const useRecipesStore = defineStore('recipes', () => {
  const records = ref<RecipeRecord[]>([])
  const { data: changed, post } = useBroadcastChannel<string[], string[]>({ name: 'airi:recipes' })
  let pendingLoad = moveLegacyRecipes()
    .catch(error => console.warn('[recipes] Failed to move the recipes from localStorage:', errorMessageFrom(error)))

  const recipes = computed(() => records.value.map(record => record.recipe))
  const usable = computed(() => usableRecipes(recipes.value))
  /**
   * The recipes that an answer of a decision can lead to: each one with steps or a decision. A change that waits is no
   * target, because an approval moves it into its recipe and its id goes.
   */
  const decisionTargets = computed(() => recipes.value.filter(recipe => !recipe.replaces && (recipe.instructions.trim() || recipe.decision)))

  /** Reads the recipes again, after the reads that started before. */
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      records.value = await recipesRepo.list()
    })
    return pendingLoad
  }

  /**
   * Resolves after every read that started before the call, the first read and the move from localStorage included.
   * Until then, `recipes` is empty because nothing is read yet, not because the owner has no recipes.
   */
  function ready() {
    return pendingLoad.catch(() => {})
  }

  /** Reads the recipes again after a change, and tells the other windows. */
  async function publish(ids: string[]) {
    await load()
    post(ids)
  }

  /** Adds a recipe at the end of the list. */
  async function insert(recipe: Recipe) {
    await recipesRepo.add([recipe], Date.now())
    await publish([recipe.id])
  }

  /**
   * Changes some fields of one recipe on its stored record, so a change never brings back an older value of another field.
   * Its place in the list stays. A removed recipe stays removed.
   */
  async function change(id: string, fields: Partial<Recipe>) {
    if (await recipesRepo.change(id, fields, Date.now()))
      await publish([id])
  }

  async function setEnabled(id: string, enabled: boolean) {
    await change(id, { enabled })
  }

  /** The owner's one-time authorization. Later uses need no prompt. */
  async function approve(id: string) {
    await change(id, { approved: true })
  }

  /** Adds an owner recipe. The owner wrote it, so it starts approved. */
  async function add(recipe: Omit<Recipe, 'id' | 'source' | 'approved'>) {
    await insert({ ...recipe, id: `user:${nanoid()}`, source: 'user', approved: true })
  }

  /**
   * Stores a recipe that the owner did not write: a proposal of the model, or a recipe from a file. It waits
   * unapproved and disabled until the owner reviews it.
   */
  async function propose(recipe: RecipeFields, source: 'model' | 'imported') {
    const proposal: Recipe = { ...recipe, id: `${source}:${nanoid()}`, source, approved: false, enabled: false }
    await insert(proposal)
    return proposal
  }

  /**
   * Changes what a recipe does. Its source, switch, and approval stay.
   */
  async function update(id: string, fields: RecipeFields) {
    await change(id, fields)
  }

  /**
   * Stores a change that the model proposes to a recipe, with only the fields that the change changes. It waits
   * unapproved until the owner decides. See `recipesRepo.proposeChange` for where it goes. Resolves to the record that
   * took it, with its version for the approval, or `undefined` when the recipe is gone.
   */
  async function proposeChange(targetId: string, fields: Partial<RecipeFields>): Promise<{ recipe: Recipe, version: number } | undefined> {
    const record = await recipesRepo.proposeChange(targetId, fields, `model:${nanoid()}`, Date.now())
    if (!record)
      return undefined
    await publish([record.id])
    return { recipe: record.recipe, version: record.updatedAt }
  }

  /** The version of a stored recipe, which changes with each write. An approval checks it against what its card showed. */
  function versionOf(id: string) {
    return records.value.find(record => record.id === id)?.updatedAt
  }

  /**
   * Approves a recipe that waits, and turns it on. A change of an approved recipe moves into that recipe. See
   * `recipesRepo.accept`. With `version`, a record that changed after its card showed stays, and the result says `stale`.
   * Every window and conversation that waits on the recipe hears the decision.
   */
  async function accept(id: string, version?: number): Promise<RecipeAcceptResult> {
    const result = await recipesRepo.accept(id, version, Date.now())
    const target = recipes.value.find(recipe => recipe.id === id)?.replaces
    await publish(target ? [id, target] : [id])
    if (result === 'accepted')
      announce(id, true)
    return result
  }

  /** The listeners of the decisions of the owner, in this window. Other windows hear them over the channel. */
  const deciders = new Set<(id: string, approved: boolean) => void>()
  const { data: decided, post: postDecision } = useBroadcastChannel<{ id: string, approved: boolean }, { id: string, approved: boolean }>({ name: 'airi:recipe-decisions' })
  watch(decided, (decision) => {
    if (decision)
      deciders.forEach(listener => listener(decision.id, decision.approved))
  })

  /** Tells every window that the owner approved or removed a recipe that waits, by its id. */
  function announce(id: string, approved: boolean) {
    deciders.forEach(listener => listener(id, approved))
    postDecision({ id, approved })
  }

  /**
   * Listens to the decisions of the owner on recipes that wait, from Settings or a card of any conversation. An approval
   * card that waits on the same recipe ends with the decision. Returns the function that stops it.
   */
  function onDecided(listener: (id: string, approved: boolean) => void) {
    deciders.add(listener)
    return () => deciders.delete(listener)
  }

  /**
   * Turns the asking of one capability off or on, from the card that asked. The owner answered "always allow" there,
   * so this changes no other field of the recipe.
   */
  async function setPermissionAllowed(id: string, kind: RecipePermission['kind'], allowed: boolean) {
    const recipe = recipes.value.find(entry => entry.id === id)
    if (!recipe?.permissions?.some(permission => permission.kind === kind))
      return
    await change(id, { permissions: recipe.permissions.map(permission => permission.kind === kind ? { kind, purpose: permission.purpose, ...(allowed ? { allowed: true } : {}) } : permission) })
  }

  /** Removes a recipe, with what its cards stored for every account. */
  async function remove(id: string) {
    await recipesRepo.remove([id], Date.now())
    await useRecipeStorageStore().removeRecipe(id)
    await publish([id])
    announce(id, false)
  }

  async function resetState() {
    await recipesRepo.clear()
    await useRecipeStorageStore().clearAll()
    await load()
    post([])
  }

  function reload() {
    void load().catch(error => console.warn('[recipes] Failed to read the recipes:', errorMessageFrom(error)))
  }
  watch(changed, reload)
  reload()

  return {
    recipes,
    usable,
    decisionTargets,
    ready,
    setEnabled,
    approve,
    add,
    propose,
    proposeChange,
    versionOf,
    accept,
    onDecided,
    update,
    setPermissionAllowed,
    remove,
    resetState,
  }
})
