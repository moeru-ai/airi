import type { RecipeStorageRecord } from '../database/repos/recipe-storage.repo'

import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

import { recipeStorageRepo } from '../database/repos/recipe-storage.repo'

/** The key of a record in this store and in the messages to other windows. */
const keyOf = (recipeId: string, userId: string) => `${recipeId}:${userId}`

/**
 * The storage of each recipe, by recipe and account, as the cards of the recipe read it. Only a recipe whose module
 * declares `storage` has one. A card reads it while it draws, so this store keeps each record that it read. The part
 * runtime of the chat changes it with `change`. After a write, the other windows read the record again, so every window
 * draws the new value.
 */
/** What a step on the storage gives back: its result, and the value to write, or `kept` for a value written elsewhere. */
interface StorageStep<T> {
  result: T
  write?: { value: unknown, version: number }
  kept?: boolean
}

export const useRecipeStorageStore = defineStore('recipe-storage', () => {
  /** The records read so far. A key that is missing reads as no record until its first read ends. */
  const records = ref<Record<string, RecipeStorageRecord | undefined>>({})
  /** The latest read or write of each key, so a reader after a write gets the written record. A failed read leaves. */
  const reads = new Map<string, Promise<RecipeStorageRecord | undefined>>()
  // NOTICE:
  // Each message is a new array. The channel keeps the last message in a `shallowRef`, so the same string key a second
  // time does not run `watch`.
  // Source: `useBroadcastChannel` in `@vueuse/core` 14.4.0.
  // Removal condition: the composable triggers on every message.
  const { data: changed, post } = useBroadcastChannel<string[], string[]>({ name: 'airi:recipe-storage' })

  /** Changes the record of one key in place, so only the cards that read this record draw again. */
  function keep(key: string, record: RecipeStorageRecord | undefined) {
    if (record)
      records.value[key] = record
    else
      delete records.value[key]
  }

  function read(key: string, recipeId: string, userId: string) {
    const pending = recipeStorageRepo.get(recipeId, userId).then((record) => {
      if (reads.get(key) === pending)
        keep(key, record)
      return record
    }, (error) => {
      // The next reader tries the database again, and the record that this store keeps stays.
      if (reads.get(key) === pending)
        reads.delete(key)
      throw error
    })
    reads.set(key, pending)
    return pending
  }

  /** The record of a recipe for an account. It reads the database once, and then the record that this store keeps. */
  function load(recipeId: string, userId: string): Promise<RecipeStorageRecord | undefined> {
    const key = keyOf(recipeId, userId)
    return reads.get(key) ?? read(key, recipeId, userId)
  }

  /** The record for a card that draws now. The first call starts the read, and the card draws again when it ends. */
  function recordOf(recipeId: string, userId: string): RecipeStorageRecord | undefined {
    const key = keyOf(recipeId, userId)
    if (!reads.has(key))
      void read(key, recipeId, userId)
    return records.value[key]
  }

  /**
   * Reads the record of a recipe for an account from the database, runs `use` with it, and writes the value that `use`
   * gives with its version, after `use` resolves. `kept` says that `use` wrote the record itself in another transaction,
   * for example the change of an event of a card, so the cards read it again. Every window takes one lock for each
   * record, so an event of another part reads after the write ends. The cards draw the new value after the database
   * keeps it. A failed write keeps the old value and rejects.
   */
  async function change<T>(recipeId: string, userId: string, use: (record: RecipeStorageRecord | undefined) => Promise<StorageStep<T>> | StorageStep<T>): Promise<T> {
    const key = keyOf(recipeId, userId)
    return navigator.locks.request(`airi:recipe-storage:${key}`, async () => {
      const { result, write, kept } = await use(await recipeStorageRepo.get(recipeId, userId))
      if (kept) {
        const record = await recipeStorageRepo.get(recipeId, userId)
        reads.set(key, Promise.resolve(record))
        keep(key, record)
        post([key])
        return result
      }
      if (!write)
        return result
      const record: RecipeStorageRecord = { ...write, updatedAt: Date.now() }
      await recipeStorageRepo.set(recipeId, userId, record.value, record.version, record.updatedAt)
      reads.set(key, Promise.resolve(record))
      keep(key, record)
      post([key])
      return result
    })
  }

  /** Clears the storage of a recipe for one account, from the edit page. */
  async function clear(recipeId: string, userId: string) {
    const key = keyOf(recipeId, userId)
    await recipeStorageRepo.remove(recipeId, userId)
    forget(key)
    post([key])
  }

  /** Removes the storage of a recipe for every account, when the owner removes the recipe. */
  async function removeRecipe(recipeId: string) {
    await recipeStorageRepo.removeRecipe(recipeId)
    forget(`${recipeId}:`)
    post([`${recipeId}:`])
  }

  /** Deletes the storage of every recipe, when the owner deletes all data. */
  async function clearAll() {
    await recipeStorageRepo.clear()
    forget('')
    post([''])
  }

  /** Drops the kept records whose keys start with `prefix`, so the next card that draws reads them again. */
  function forget(prefix: string) {
    // A Map allows deleting the key that its iteration stands on.
    for (const key of reads.keys()) {
      if (key.startsWith(prefix))
        reads.delete(key)
    }
    for (const key of Object.keys(records.value)) {
      if (key.startsWith(prefix))
        keep(key, undefined)
    }
  }

  // Another window wrote or cleared a record, or removed records by a prefix that ends with `:`. A key that this window
  // never read needs nothing.
  watch(changed, (message) => {
    const key = message?.[0]
    if (key === undefined)
      return
    if (key === '' || key.endsWith(':')) {
      forget(key)
      return
    }
    if (!reads.has(key))
      return
    const colon = key.lastIndexOf(':')
    void read(key, key.slice(0, colon), key.slice(colon + 1))
  })

  return { records, load, recordOf, change, clear, removeRecipe, clearAll }
})
