import type { Recipe, RecipeContent, RecipePermission } from '@proj-airi/core-agent'
import type { RecipeRevocation } from '@proj-airi/server-sdk-shared'

import type { RecipeHistoryEntry } from '../database/repos/recipe-history.repo'
import type { RecipeAcceptResult, RecipeAddResult, RecipeEditResult, RecipeGrant, RecipeGrantResult, RecipeRecord, RecipeRestoreResult, RecipeSigning, RecipeHistory as StoredRecipeHistory } from '../database/repos/recipes.repo'
import type { DocumentCollection } from '../libs/account-sync/document-collection'
import type { RunningRecipe } from '../libs/bubble-cards/recipe-scripts'
import type { RecipeTrust, RecipeVersionMark, VerifiedTrust } from '../libs/recipe-signature'

import { errorMessageFrom } from '@moeru/std'
import { isStartableRecipe, usableRecipes } from '@proj-airi/core-agent'
import { useCrossWindowChannel } from '@proj-airi/stage-shared/composables'
import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { recipeLocalsRepo } from '../database/repos/recipe-locals.repo'
import { recipeTrustRepo } from '../database/repos/recipe-trust.repo'
import { recipesRepo } from '../database/repos/recipes.repo'
import { RECIPES_FEED } from '../libs/account-sync/document-feed'
import { moduleWithLocals } from '../libs/bubble-cards/recipe-card-check'
import { RecipeScripts } from '../libs/bubble-cards/recipe-scripts'
import { recipeWith, versionsOfChange } from '../libs/recipe-content'
import { blockOf, revocationOf, verifiedTrustOf } from '../libs/recipe-signature'
import { joinRecipe, recipeConflictCopy, recipeDocumentId, recipeIdOfDocument, splitRecipe } from '../libs/recipe-sync/recipe-fields'
import { useRecipeStorageStore } from './recipe-storage'

export type { RecipeHistoryEntry } from '../database/repos/recipe-history.repo'
export type { RecipeAddResult, RecipeEditResult, RecipeGrant, RecipeGrantResult } from '../database/repos/recipes.repo'

/** The fields that the owner writes in the recipe editor. */
export type RecipeFields = RecipeContent

export type { DecisionAction, Recipe, RecipeCard, RecipePermission } from '@proj-airi/core-agent'

/** An entry of the history of a recipe, with the block that the recipe has after a restore of it. */
export type RecipeVersion = RecipeHistoryEntry & { block?: RecipeRevocation }

/**
 * The recipe whose cards a preview draws. Without `shown`, the cards belong to the stored recipe `id` and follow its block.
 *
 * An approval card outlives the change that it shows, so it brings the version that it showed in `shown`. A card from before
 * the app kept versions has `unknown`. While the change `id` waits for the owner, `waits` adds the blocks of the change.
 */
export interface PreviewedCards {
  id: string
  shown?: RecipeVersionMark & { recipeId: string } | 'unknown'
  waits?: boolean
}

/** See `recipesRepo.history`. */
export interface RecipeHistory extends Pick<StoredRecipeHistory, 'waiting'> {
  entries: RecipeVersion[]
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
 */
export const useRecipesStore = defineStore('recipes', () => {
  const records = ref<RecipeRecord[]>([])
  /** The removed recipes and the time of each removal. Only the account sync reads them. */
  let removed = new Map<string, number>()
  const { data: changed, post } = useCrossWindowChannel<string[]>('airi:recipes')
  let pendingLoad: Promise<void> = Promise.resolve()

  /** The last answers of Cloud about signatures, as this device stored them. */
  const trust = shallowRef<RecipeTrust>()
  /** The keys that this client trusts now. */
  const verified = shallowRef(verifiedTrustOf(undefined))
  const keyRing = computed(() => verified.value.keyRing)
  /** The harmful recipes that the stored list names. The list holds offline and after a sign-out. */
  const revocations = computed(() => verified.value.revocations)
  /** The recipes of this device that the list covers, by recipe id. */
  const blocked = shallowRef<ReadonlyMap<string, RecipeRevocation>>(new Map())

  const recipes = computed(() => records.value.map(record => record.recipe))
  /** The recipes that run. A blocked recipe keeps its switch, so it runs again after the end of the block. */
  const usable = computed(() => usableRecipes(recipes.value).filter(recipe => !blocked.value.has(recipe.id)))

  /** Whether a recipe runs with this code now. Each run of its code asks it, so no caller runs a version of before. */
  function runs({ id, module }: RunningRecipe) {
    return usable.value.some(recipe => recipe.id === id && (recipe.module ?? '') === (module ?? ''))
  }
  const scripts = new RecipeScripts(runs)
  watch(usable, list => scripts.keep(new Set(list.map(recipe => recipe.id))))

  /**
   * The usable recipes that a conversation can start (see `isStartableRecipe`). The `/` menu, the code words of a
   * message, and the recipe tool read this list, and the host narrows it for each turn.
   */
  const startable = computed(() => usable.value.filter(isStartableRecipe))
  /**
   * The recipes that an answer of a decision can lead to: each one with steps or a decision. A change that waits is no
   * target, because an approval moves it into its recipe and its id goes.
   */
  const decisionTargets = computed(() => recipes.value.filter(recipe => !recipe.replaces && isStartableRecipe(recipe)))

  /**
   * The block of a version that no record holds any more, for example one that an old card of the chat shows. A block of the
   * whole recipe or of its author covers each of its versions, also one from before the signature.
   */
  function blockOfVersion({ recipeId, ...mark }: RecipeVersionMark & { recipeId?: string }): RecipeRevocation | undefined {
    const block = blocked.value.get(recipeId ?? '')
    return block && block.scope !== 'release' ? block : revocationOf(verified.value, mark)
  }

  function isPreviewBlocked({ id, shown, waits }: PreviewedCards): boolean {
    if ((!shown || waits) && blocked.value.has(id))
      return true
    // Nothing tells whether a list covers an unknown version, so its cards show their text as soon as there is a list.
    return shown === 'unknown' ? revocations.value.length > 0 : shown !== undefined && blockOfVersion(shown) !== undefined
  }

  /**
   * The blocks of the stored recipes, by recipe id. The pages read them to show a block. An approval looks again at the
   * stored records (see `recipesRepo.accept`).
   */
  async function blocksOf(live: readonly RecipeRecord[], proven: VerifiedTrust) {
    const blocks = new Map<string, RecipeRevocation>()
    if (!proven.revocations.length)
      return blocks
    const byId = new Map(live.map(({ id, recipe }) => [id, recipe]))
    await Promise.all(live.map(async ({ id, recipe }) => {
      const target = recipe.replaces ? byId.get(recipe.replaces) : undefined
      const block = await blockOf(proven, versionsOfChange(target, recipe))
      if (block)
        blocks.set(id, block)
    }))
    return blocks
  }

  /** Reads the recipes again, after the reads that started before. */
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      let [live, removals, stored] = await Promise.all([recipesRepo.list(), recipesRepo.listRemoved(), recipeTrustRepo.read()])
      // No two recipes share a name, also when the account sync or a restored backup brought one (see `renameSharedNames`).
      if (await recipesRepo.renameSharedNames(live, Date.now()))
        live = await recipesRepo.list()
      const proven = isEqual(stored, trust.value) ? verified.value : verifiedTrustOf(stored)
      const covered = await blocksOf(live, proven)
      // The list, its blocks, and the recipes change together, with no await between. So no recipe runs while the list
      // already names it, and a blocked recipe of another device never runs in between.
      if (proven !== verified.value) {
        trust.value = stored
        verified.value = proven
      }
      if (!isEqual(covered, blocked.value))
        blocked.value = covered
      // A new array starts the account sync again, so keep the array when nothing changed.
      if (!isEqual(live, records.value))
        records.value = live
      removed = removals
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

  /**
   * Adds a recipe at the end of the list. Resolves to the recipe as stored, or `undefined` when another recipe has its
   * name. See `recipesRepo.add`.
   */
  async function insert(recipe: Recipe, options?: { freeNames?: boolean }): Promise<Recipe | undefined> {
    const result = await recipesRepo.add([recipe], Date.now(), options)
    // A taken name changes nothing, and the read shows the page the recipe that has it.
    if (result === 'name-taken') {
      await load()
      return undefined
    }
    await publish([recipe.id])
    return result[0]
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
  async function add(recipe: Omit<Recipe, 'id' | 'source' | 'approved'>): Promise<RecipeAddResult> {
    return await insert({ ...recipe, id: `user:${nanoid()}`, source: 'user', approved: true }) ? 'added' : 'name-taken'
  }

  /**
   * Stores a recipe that the owner did not write: a proposal of the model, or a recipe from a file. It waits
   * unapproved and disabled until the owner reviews it. A recipe from a file takes the next free name, for example
   * `Water 2`, and keeps `kept` of its file (see `importedFieldsOf`). A proposal keeps its name, and resolves to `undefined` when
   * another recipe has it.
   */
  async function propose(recipe: RecipeFields, source: 'model' | 'imported', kept?: Pick<Recipe, 'signed' | 'file'>) {
    return insert({ ...recipe, id: `${source}:${nanoid()}`, source, approved: false, enabled: false, ...kept }, { freeNames: source === 'imported' })
  }

  /** Stores signatures of Cloud. Resolves to the ids of the recipes that took theirs. See `recipesRepo.sign`. */
  async function setSignatures(signatures: readonly RecipeSigning[]) {
    const took = await recipesRepo.sign(signatures, Date.now())
    await publish(took)
    return took
  }

  /** Stores the answers of Cloud about signatures. Every window reads its recipes again with the new blocks. */
  async function setTrust(answer: RecipeTrust) {
    await recipeTrustRepo.write(answer)
    await publish([])
  }

  /**
   * Changes what a recipe does with the fields that the owner changed. A field that `fields` leaves out keeps its stored
   * value. The source, the switch, and the approval stay. `shownModule` is the code that the page showed with the session
   * lanes in `fields`, and `grants` are the switches of capabilities that it showed. See `recipesRepo.edit`.
   */
  async function update(id: string, fields: Partial<Omit<RecipeFields, 'permissions'>> & Pick<Recipe, 'keepsSessionMode'>, shownModule: string | undefined, grants: readonly RecipeGrant[] = []): Promise<RecipeEditResult> {
    const result = await recipesRepo.edit(id, fields, shownModule, grants, Date.now())
    // A taken name changes nothing, and the read shows the page the recipe that has it.
    if (result === 'name-taken')
      await load()
    else if (result !== 'gone')
      await publish([id])
    return result
  }

  /**
   * Prepares a recipe for other people: each step of this computer takes the sentence that describes the code of this
   * computer, and the code stays here. The owner read the sentence on the approval card of that code. Resolves to the
   * recipe as it is stored then. A page calls it before a signature and before an export without one.
   */
  async function describeSteps(recipe: Recipe): Promise<Recipe> {
    const steps = recipe.module ? await recipeLocalsRepo.list(recipe.id) : []
    const sentences = Object.fromEntries(steps.flatMap(({ name, does }) => does ? [[name, does]] : []))
    const module = recipe.module && await moduleWithLocals(recipe.module, sentences, () => !blocked.value.has(recipe.id))
    if (module === recipe.module)
      return recipe
    // The code does the same as before, so the recipe keeps the approval mode of its cards.
    await update(recipe.id, { module, keepsSessionMode: recipe.keepsSessionMode }, module)
    return recipes.value.find(({ id }) => id === recipe.id) ?? recipe
  }

  /**
   * Stores a change that the model proposes to a recipe, with only the fields that the change changes. It waits
   * unapproved until the owner decides. See `recipesRepo.proposeChange` for where it goes. Resolves to the record that
   * took it, `undefined` when the recipe is gone, or `name-taken` when another recipe has the new name.
   */
  async function proposeChange(targetId: string, fields: Partial<RecipeFields>): Promise<Recipe | undefined | 'name-taken'> {
    const record = await recipesRepo.proposeChange(targetId, fields, `model:${nanoid()}`, Date.now())
    if (record === 'name-taken') {
      await load()
      return record
    }
    if (!record)
      return undefined
    await publish([record.id])
    return record.recipe
  }

  /**
   * Approves a recipe that waits, and turns it on. A change of an approved recipe moves into that recipe. See
   * `recipesRepo.accept`. `shown` is what the owner saw. A record whose content differs from it stays, and the result
   * says `stale`. Every window and conversation that waits on the recipe hears the decision.
   */
  async function accept(id: string, shown: RecipeContent): Promise<RecipeAcceptResult> {
    const result = await recipesRepo.accept(id, shown, Date.now())
    const target = recipes.value.find(recipe => recipe.id === id)?.replaces
    await publish(target ? [id, target] : [id])
    if (result === 'accepted')
      announce(id, true)
    return result
  }

  /** The listeners of the decisions of the owner, in this window. Other windows hear them over the channel. */
  const deciders = new Set<(id: string, approved: boolean) => void>()
  const { data: decided, post: postDecision } = useCrossWindowChannel<{ id: string, approved: boolean }>('airi:recipe-decisions')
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
   * Turns the asking of one capability off or on, from the answer "always allow" to a question or from the page of the
   * timers. The switch holds for the purpose that the owner saw, and the result says `stale` when the recipe declares
   * another purpose now. See `recipesRepo.grant`.
   */
  async function setPermissionAllowed(id: string, kind: RecipePermission['kind'], purpose: string, allowed: boolean): Promise<RecipeGrantResult> {
    const result = await recipesRepo.grant(id, [{ kind, purpose, allowed }], Date.now())
    // A switch for a purpose of before reads the recipe again, so the page shows the purpose of now.
    if (result === 'granted')
      await publish([id])
    else if (result === 'stale')
      await load()
    return result
  }

  /** What an approved recipe did over time. See `recipesRepo.history`. */
  async function historyOf(id: string): Promise<RecipeHistory> {
    const { entries, waiting } = await recipesRepo.history(id)
    const recipe = recipes.value.find(item => item.id === id)
    return { entries: await Promise.all(entries.map(async entry => ({ ...entry, block: recipe && await blockOf(verified.value, [recipeWith(recipe, entry.content)]) }))), waiting }
  }

  /** Gives a recipe the content that it had at `at`, the time of an entry of its history. See `recipesRepo.restore`. */
  async function restore(id: string, at: number): Promise<RecipeRestoreResult> {
    const result = await recipesRepo.restore(id, at, Date.now())
    await publish([id])
    return result
  }

  /** Removes a recipe, with what its cards stored for every account. */
  async function remove(id: string) {
    await recipesRepo.remove([id], Date.now())
    await useRecipeStorageStore().removeRecipe(id)
    await publish([id])
    announce(id, false)
  }

  /**
   * Removes a recipe of the model that still waits for approval, when no call of the chat took it. A recipe that the
   * owner approved meanwhile stays, with what its cards stored. See `recipesRepo.discard`.
   */
  async function discard(id: string) {
    if (!await recipesRepo.discard(id, Date.now()))
      return
    await useRecipeStorageStore().removeRecipe(id)
    await publish([id])
    announce(id, false)
  }

  /** Puts the recipes of a backup back. See `recipesRepo.restoreBackup`. The account sync carries them like an edit. */
  async function restoreBackup(backup: readonly Recipe[]) {
    await recipesRepo.restoreBackup(backup, Date.now())
    await publish(backup.map(recipe => recipe.id))
  }

  async function resetState() {
    await recipesRepo.clear()
    // Without a sync state, the next run reads the account as a new device does. The copies in the account stay.
    await documentSyncRepo.removeStates(RECIPES_FEED.name)
    await useRecipeStorageStore().clearAll()
    await load()
    post([])
  }

  /**
   * The recipes as a field-sync feature of the account sync: one document for each recipe. See `libs/recipe-sync`.
   * The store reads the recipes before each sync, so the sync reads and compares them in one task.
   */
  function accountSyncCollection(isEnabled: () => boolean): DocumentCollection {
    /** The `updatedAt` of each record, live or removed, as the last `readLocal` saw it. */
    let seen = new Map<string, number>()
    return {
      feed: RECIPES_FEED,
      path: '/api/v1/recipes',
      isEnabled,
      prepare: load,
      readLocal() {
        seen = new Map([...removed, ...records.value.map(record => [record.id, record.updatedAt] as const)])
        return Object.fromEntries(records.value.map(record => [recipeDocumentId(record.id), splitRecipe(record)]))
      },
      readDeleted: () => new Set([...removed.keys()].map(recipeDocumentId)),
      async applyLocal(changes) {
        const now = Date.now()
        const rejected: string[] = []
        const upserts: RecipeRecord[] = []
        for (const [documentId, fields] of Object.entries(changes.upserts)) {
          const recipeId = recipeIdOfDocument(documentId)
          const record = recipeId ? joinRecipe(recipeId, fields, now) : undefined
          if (record)
            upserts.push(record)
          else
            rejected.push(documentId)
        }
        const removals = changes.removals.flatMap(documentId => recipeIdOfDocument(documentId) ?? [])
        const order = Math.max(0, ...records.value.map(record => record.order))
        const copies = changes.conflictCopies.flatMap(({ documentId, fields }, index) => {
          const of = recipeIdOfDocument(documentId)
          const record = of ? recipeConflictCopy(fields, order + 1 + index, now) : undefined
          return of && record ? [{ of, record }] : []
        })

        const stale = await recipesRepo.applySynced({ upserts, removals, copies }, seen, now)
        // Another device removed these recipes. What their cards stored on this device goes with them.
        await Promise.all(removals.filter(id => !stale.includes(id)).map(id => useRecipeStorageStore().removeRecipe(id)))
        const changed = [...upserts.map(record => record.id), ...removals, ...copies.map(copy => copy.record.id)]
        if (changed.length > 0)
          await publish(changed)
        return { rejected: [...rejected, ...stale.map(recipeDocumentId)] }
      },
    }
  }

  function reload() {
    void load().catch(error => console.warn('[recipes] Failed to read the recipes:', errorMessageFrom(error)))
  }
  watch(changed, reload)
  reload()

  return {
    recipes,
    trust,
    keyRing,
    revocations,
    blocked,
    blockOfVersion,
    isPreviewBlocked,
    runs,
    scriptOf: (recipe: RunningRecipe) => scripts.of(recipe),
    usable,
    startable,
    decisionTargets,
    ready,
    load,
    setEnabled,
    approve,
    add,
    propose,
    setSignatures,
    setTrust,
    proposeChange,
    accept,
    onDecided,
    update,
    describeSteps,
    setPermissionAllowed,
    historyOf,
    restore,
    remove,
    discard,
    restoreBackup,
    resetState,
    accountSyncCollection,
  }
})
