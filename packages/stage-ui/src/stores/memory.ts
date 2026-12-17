import type { MemorySyncSnapshot, StoredMemory } from '../database/repos/memory.repo'
import type { AccountDataHandlers } from '../libs/account-data'
import type { DocumentSyncClient } from '../libs/document-sync'
import type { MemoryEntry, MemoryWrite } from '../types/memory'

import { errorMessageFrom } from '@moeru/std'
import { useLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { v7 as uuidv7 } from 'uuid'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { claimAccountData } from '../libs/account-data'
import { authedFetch } from '../libs/auth-fetch'
import { createDocumentSyncClient, synchronize } from '../libs/document-sync'
import { MEMORY_SYNC_FLAG } from '../libs/feature-flags'
import { MEMORY_SYNC_STATE_NAME, memoryChangesOf, splitMemories } from '../libs/memory-sync'
import { SERVER_URL } from '../libs/server'
import { SyncRunner, watchSyncTriggers } from '../libs/sync-runner'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useSyncPreferencesStore } from './sync-preferences'

const LEGACY_ENTRIES_STORAGE_KEY = 'memory/entries'
const MEMORIES_PATH = '/api/v1/character-memories'
const SYNC_STATE_NAME = MEMORY_SYNC_STATE_NAME
/** One sync run at a time for all windows. A reset takes it too, so a run cannot save a state from before the reset. */
const SYNC_LOCK_NAME = 'airi:memory-sync'
/** Names the memories in the record of which account owns the local data. */
const ACCOUNT_DATA_FEATURE = 'character-memories'

// NOTICE:
// Up to v0.13.1 the entries were in localStorage under `memory/entries`, keyed by a name that the model chose.
// localStorage holds a few megabytes, and two facts could share a name. IndexedDB keeps the entries now, with store-made ids.
// Move them once. The lock keeps two windows that start together from moving them twice.
// Removal condition: two releases after the release that moves them.
async function moveLegacyEntries() {
  if (!globalThis.localStorage?.getItem(LEGACY_ENTRIES_STORAGE_KEY))
    return
  await navigator.locks.request('airi:memory-move', async () => {
    const stored = localStorage.getItem(LEGACY_ENTRIES_STORAGE_KEY)
    if (!stored)
      return
    const legacy: (Omit<MemoryEntry, 'id'> & { name: string })[] = JSON.parse(stored)
    await memoryRepo.add(legacy.map(({ description, body, persona, updatedAt }) => ({ id: uuidv7(), description, body, persona, updatedAt })))
    localStorage.removeItem(LEGACY_ENTRIES_STORAGE_KEY)
  })
}

/**
 * Long-term memory as a small index and one entry per fact, kept by the character itself.
 * IndexedDB keeps the entries. After each change, the other windows read them again.
 *
 * Use when:
 * - A run reads the index or an entry, writes or forgets a fact, or Settings lists the memories by card.
 *
 * Expects:
 * - Callers pass the character card of the run. It reads its own memories and the general ones.
 * - Only the owner makes a memory general or changes a general one, in Settings or on an approval card. A run writes
 *   and forgets only its own card's memories.
 *
 * Returns:
 * - Whether memory is on, entries, `ready` for the first read, the index for a card, and actions that change entries.
 *
 * A signed-in device syncs the entries to the account under the `characters` switch. Every window can start a run.
 * A Web Lock keeps one run at a time for all windows.
 */
export const useMemoryStore = defineStore('memory', () => {
  const enabled = useLocalStorageManualReset<boolean>('memory/enabled', true)
  const entries = ref<MemoryEntry[]>([])
  const { data: changed, post } = useBroadcastChannel<string[], string[]>({ name: 'airi:memory' })
  let pendingLoad = moveLegacyEntries()
    .catch(error => console.warn('[memory] Failed to move the entries from localStorage:', errorMessageFrom(error)))

  /** Reads the entries again, after the reads that started before. */
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      entries.value = await memoryRepo.list()
    })
    return pendingLoad
  }

  /**
   * Resolves after every read that started before the call, the first read and the move from localStorage included.
   * Until then, `entries` is empty because nothing is read yet, not because nothing is remembered.
   */
  function ready() {
    return pendingLoad.catch(() => {})
  }

  /** Reads the entries again after a change, and tells the other windows. */
  async function publish(ids: string[]) {
    await load()
    post(ids)
  }

  /**
   * The index for a card: its own memories, then general ones, each as an id and its description.
   * A run reads it when it starts, from the entries that the window read last.
   */
  function indexFor(personaId: string) {
    const line = (entry: MemoryEntry) => `- ${entry.id}: ${entry.description}`
    const own = entries.value.filter(entry => entry.persona === personaId).map(line)
    const general = entries.value.filter(entry => !entry.persona).map(line)
    return [
      ...(own.length ? [`Your own:\n${own.join('\n')}`] : []),
      ...(general.length ? [`General:\n${general.join('\n')}`] : []),
    ].join('\n')
  }

  /** Reads an entry that the persona can see by its id: one of its own, or a general one. */
  function read(id: string, personaId: string) {
    return entries.value.find(entry => entry.id === id && (!entry.persona || entry.persona === personaId))
  }

  /**
   * Saves a fact on the card. An id of the card's own entry replaces that entry. Any other id, for example of a general
   * entry that only the owner changes, adds a new entry. Resolves to the stored entry, or undefined for an empty body.
   */
  async function write(input: MemoryWrite, personaId: string) {
    const body = input.body.trim()
    if (!body)
      return undefined
    const entry = await memoryRepo.write({ id: input.id, description: input.description.trim(), body }, personaId, Date.now())
    await publish([entry.id])
    return entry
  }

  /**
   * Adds facts that the owner brings from another AI app. A fact with a `persona` belongs to that card.
   * A fact without one is general. Resolves to the new ids. A fact with an empty body is left out.
   *
   * `onIds` gets the new ids before the first write. The writes are separate, so a failure can leave some entries
   * stored. A caller that must remove them later records the ids there.
   */
  async function addEntries(inputs: Array<Pick<MemoryEntry, 'description' | 'body' | 'persona' | 'date'>>, onIds?: (ids: string[]) => void) {
    const updatedAt = Date.now()
    const added = inputs
      .filter(input => input.body.trim())
      .map((input): MemoryEntry => ({
        id: uuidv7(),
        description: input.description.trim(),
        body: input.body.trim(),
        ...(input.persona ? { persona: input.persona } : {}),
        ...(input.date ? { date: input.date } : {}),
        updatedAt,
      }))
    if (!added.length)
      return []
    const ids = added.map(entry => entry.id)
    onIds?.(ids)
    await memoryRepo.add(added).finally(() => publish(ids))
    return ids
  }

  /** Removes entries by their ids, whoever owns them. Only the owner removes entries this way, in Settings. */
  async function removeEntries(ids: string[]) {
    if (!ids.length)
      return
    await memoryRepo.remove(ids, Date.now())
    await publish(ids)
  }

  /**
   * Changes general entries as the owner allowed on an approval card. Each change removes its entries and, unless it
   * forgets them, adds one general entry in their place. Entries that are gone or no longer general stay out.
   */
  async function changeGeneral(changes: Array<{ ids: string[], description: string | null, body: string | null }>) {
    const general = new Set(entries.value.filter(entry => !entry.persona).map(entry => entry.id))
    const ids = changes.flatMap(change => change.ids).filter(id => general.has(id))
    const added = changes
      .filter(change => change.body?.trim())
      .map(change => ({ description: change.description ?? '', body: change.body ?? '' }))
    if (ids.length)
      await removeEntries(ids)
    if (added.length)
      await addEntries(added)
  }

  /** Makes a card's memory general, so every card reads it. */
  async function makeGeneral(entry: Pick<MemoryEntry, 'id'>) {
    if (await memoryRepo.makeGeneral(entry.id, Date.now()))
      await publish([entry.id])
  }

  /** Removes one entry from Settings. */
  async function remove(entry: Pick<MemoryEntry, 'id'>) {
    await memoryRepo.remove([entry.id], Date.now())
    await publish([entry.id])
  }

  /** Forgets an entry of the card by its id. General memories belong to the owner, so a run cannot forget them. */
  async function forget(id: string, personaId: string) {
    if (!await memoryRepo.forget(id, personaId, Date.now()))
      return false
    await publish([id])
    return true
  }

  /**
   * Deletes the entries on this device. The copies in the account stay: the sync state goes too, so the next run reads
   * the account as a new device does, and does not send the missing entries as removals.
   */
  async function resetState() {
    enabled.reset()
    await navigator.locks.request(SYNC_LOCK_NAME, async () => {
      await memoryRepo.clear()
      await documentSyncRepo.removeStates(SYNC_STATE_NAME)
    })
    await publish([])
  }

  /** Replaces the entries on this device with a backup. Like a reset, it keeps the copies in the account. */
  async function restoreState(state: { enabled: boolean, entries: MemoryEntry[] }) {
    await ready()
    enabled.value = state.enabled
    await navigator.locks.request(SYNC_LOCK_NAME, async () => {
      await memoryRepo.replace(state.entries)
      await documentSyncRepo.removeStates(SYNC_STATE_NAME)
    })
    await publish(state.entries.map(entry => entry.id))
  }

  function reload() {
    void load().catch(error => console.warn('[memory] Failed to read the entries:', errorMessageFrom(error)))
  }
  watch(changed, reload)
  reload()

  const authStore = useAuthStore()
  const syncPreferences = useSyncPreferencesStore()
  const featureFlags = useFeatureFlagsStore()
  const cloudSyncEnabled = computed(() => featureFlags.isEnabled(MEMORY_SYNC_FLAG.key) && syncPreferences.isEnabled('characters'))
  let syncClient: DocumentSyncClient | undefined

  /** The memories on this device belong to one account. Another account that signs in gets its own. */
  const accountData: AccountDataHandlers<StoredMemory[]> = {
    capture: () => memoryRepo.readRecords(),
    async restore(stored, userId) {
      await memoryRepo.replaceRecords(stored ?? [])
      if (!stored)
        await documentSyncRepo.removeState(SYNC_STATE_NAME, userId)
      await publish((stored ?? []).map(record => record.id))
    },
    previousAccounts: () => documentSyncRepo.accounts(SYNC_STATE_NAME),
  }

  /**
   * Compares the entries with the account and exchanges the changes. A failed run sends the same changes again on the
   * next run. A user without an account never sends a request.
   *
   * Each run first makes the entries on this device belong to the account, even while sync is off. The entries of
   * another account that used this device then never reach this account.
   */
  async function runSynchronization(ownerId: string) {
    // During a sign-in, `userId` still names the previous account while requests send the new token.
    if (ownerId === 'local' || !authStore.isSessionVerified)
      return
    const sessionVersion = authStore.sessionVersion
    const isCurrent = () => authStore.userId === ownerId && authStore.sessionVersion === sessionVersion
    await ready()

    await navigator.locks.request(SYNC_LOCK_NAME, async () => {
      if (!isCurrent())
        return
      await claimAccountData(ACCOUNT_DATA_FEATURE, ownerId, accountData)
      if (!cloudSyncEnabled.value || !isCurrent())
        return

      syncClient ??= createDocumentSyncClient({ serverUrl: SERVER_URL, path: MEMORIES_PATH, fetch: authedFetch })
      // `synchronize` reads the device in the same task as it applies a change, so keep what the device holds here.
      let snapshot: MemorySyncSnapshot = await memoryRepo.readForSync()

      const { refused } = await synchronize({
        client: syncClient,
        state: await documentSyncRepo.getState(SYNC_STATE_NAME, ownerId) ?? { documents: {} },
        isCurrent,
        saveState: state => documentSyncRepo.saveState(SYNC_STATE_NAME, ownerId, state),
        readLocal: () => splitMemories(snapshot.entries),
        async applyLocal(changes) {
          const { documents, invalid } = memoryChangesOf(changes)
          if (documents.length === 0)
            return { rejected: invalid }
          const applied = await memoryRepo.applySynced(documents, snapshot.versions, Date.now())
          snapshot = applied.snapshot
          await publish(documents.flatMap(document => document.entries.map(entry => entry.id)))
          return { rejected: [...invalid, ...applied.rejected] }
        },
      })
      if (refused.length > 0)
        console.warn('[memory-sync] The server refused the memories of these cards. They stay on this device:', refused)
    })
  }

  const syncRunner = new SyncRunner(() => runSynchronization(authStore.userId), {
    onError: error => console.error('[memory-sync] Synchronization failed:', errorMessageFrom(error)),
  })
  onScopeDispose(() => syncRunner.dispose())

  /** Starts a sync run, or queues one after the run in progress. */
  function synchronizeMemories() {
    return syncRunner.request()
  }

  watchSyncTriggers(synchronizeMemories, {
    sources: [() => authStore.userId, cloudSyncEnabled, () => authStore.isSessionVerified],
    changes: entries,
  })

  return {
    enabled,
    entries: computed(() => entries.value),
    ready,
    indexFor,
    read,
    write,
    addEntries,
    removeEntries,
    changeGeneral,
    makeGeneral,
    forget,
    remove,
    resetState,
    restoreState,
    synchronizeMemories,
  }
})
