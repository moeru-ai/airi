import type { MemorySyncSnapshot } from '../database/repos/memory.repo'
import type { DocumentSyncClient } from '../libs/document-sync'
import type { MemoryCatalogFilter } from '../libs/memory-context'
import type { MemoryEntry, MemoryWrite } from '../types/memory'

import { errorMessageFrom } from '@moeru/std'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { v7 as uuidv7 } from 'uuid'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { documentMirrorRepo } from '../database/repos/account-sync.repo'
import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { CHARACTER_MEMORIES_FEED, createMirroredDocumentClient } from '../libs/account-sync/document-feed'
import { authedFetch } from '../libs/auth-fetch'
import { createDocumentSyncClient, synchronize } from '../libs/document-sync'
import { ACCOUNT_SYNC_FLAG, MEMORY_SYNC_FLAG } from '../libs/feature-flags'
import { memoryCatalogFor, memoryIndexFor, searchMemoryEntries } from '../libs/memory-context'
import { deletedMemoryDocuments, memoryChangesOf, splitMemories } from '../libs/memory-sync'
import { SERVER_URL } from '../libs/server'
import { SyncRunner, watchSyncTriggers } from '../libs/sync-runner'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useProfilesStore } from './profiles'
import { useSubnextMemoryStore } from './subnext-memory'
import { useSyncPreferencesStore } from './sync-preferences'

// The settings that this module reads and writes.
defineProfileSetting('memory', 'enabled', { syncGroup: 'preferences' })

const MEMORIES_PATH = '/api/v1/character-memories'
/** Names the sync state of the memories in the local storage. */
const SYNC_STATE_NAME = 'character-memories'
/** One sync run at a time for all windows. A reset takes it too, so a run cannot save a state from before the reset. */
const SYNC_LOCK_NAME = 'airi:memory-sync'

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
  const enabled = useProfileSetting<boolean>('memory.enabled', true)
  const subnext = useSubnextMemoryStore()
  const entries = ref<MemoryEntry[]>([])
  // Prompt indexes belong to the last successful database read. Every reload invalidates all character projections.
  const promptIndexes = new Map<string, string>()
  const { data: changed, post } = useBroadcastChannel<string[], string[]>({ name: 'airi:memory' })
  let pendingLoad: Promise<void> = Promise.resolve()

  /** Reads the entries again, after the reads that started before. */
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      entries.value = await memoryRepo.list()
      promptIndexes.clear()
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
    if (subnext.active)
      await synchronizeNative()
  }

  /** Each window reads the database under one lock, so an older window cannot resurrect facts removed elsewhere. */
  function synchronizeNative() {
    return navigator.locks.request('airi:subnext-memory', async () => {
      await subnext.synchronize(await memoryRepo.list())
    })
  }

  /**
   * A bounded index for a card: its own memories, then general ones, each as an id and its description.
   * A run reads it when it starts, from the entries that the window read last.
   */
  function indexFor(personaId: string) {
    if (subnext.active)
      return 'Subnext keeps the full persistent memory graph. Search memory to recall facts with their source spans.'
    const cached = promptIndexes.get(personaId)
    if (cached !== undefined)
      return cached
    const index = memoryIndexFor(entries.value, personaId)
    promptIndexes.set(personaId, index)
    return index
  }

  /** Searches the card's own facts and general facts, including entries omitted from the prompt index. */
  function search(query: string, personaId: string, offset: number) {
    if (subnext.active) {
      if (!query.trim())
        return 'Give keywords for native memory recall. Subnext returns a bounded working set for each query.'
      if (offset !== 0)
        return 'Native memory returns one bounded working set. Refine the query instead of requesting an offset page.'
      return navigator.locks.request('airi:subnext-memory', async () => {
        await subnext.synchronize(await memoryRepo.list())
        return subnext.recall(query, personaId)
      })
    }
    return searchMemoryEntries(entries.value, personaId, query, offset)
  }

  /** The complete local catalog remains browsable when native search supplies the working set. */
  function catalog(personaId: string, filter: MemoryCatalogFilter) {
    return memoryCatalogFor(entries.value, personaId, filter)
  }

  /** Returns the native graph's audit path. Historical values in an explanation are not current facts. */
  function explain(nodeId: string, personaId: string, scope: 'own' | 'general') {
    return subnext.explain(nodeId, personaId, scope)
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
    if (!body || !personaId.trim())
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
    if (!personaId.trim())
      return false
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
  const profilesStore = useProfilesStore()
  const syncPreferences = useSyncPreferencesStore()
  const featureFlags = useFeatureFlagsStore()
  const cloudSyncEnabled = computed(() => featureFlags.isEnabled(MEMORY_SYNC_FLAG.key) && syncPreferences.isEnabled('characters'))
  let syncClient: DocumentSyncClient | undefined

  /**
   * Compares the entries with the account and exchanges the changes. A failed run sends the same changes again on the
   * next run. A user without an account never sends a request.
   */
  async function runSynchronization(ownerId: string) {
    // During a sign-in, `userId` still names the previous account while requests send the new token.
    if (ownerId === 'local' || !cloudSyncEnabled.value || !authStore.isSessionVerified || !profilesStore.canSyncAccount(ownerId))
      return
    const sessionVersion = authStore.sessionVersion
    if (!await profilesStore.ensureAccountProfile(ownerId))
      return
    if (authStore.userId !== ownerId || authStore.sessionVersion !== sessionVersion || !profilesStore.canSyncAccount(ownerId))
      return
    await ready()

    await navigator.locks.request(SYNC_LOCK_NAME, async () => {
      syncClient ??= createDocumentSyncClient({ serverUrl: SERVER_URL, path: MEMORIES_PATH, fetch: authedFetch })
      // `synchronize` reads the device in the same task as it applies a change, so keep what the device holds here.
      let snapshot: MemorySyncSnapshot = await memoryRepo.readForSync()

      // The new account starts its own run. A request after the change sends its credentials.
      const isCurrent = () => authStore.userId === ownerId && authStore.sessionVersion === sessionVersion && profilesStore.canSyncAccount(ownerId)
      // With the account sync, the change feed keeps a mirror of the account documents, and a run reads it
      // instead of the full list.
      const client = featureFlags.isEnabled(ACCOUNT_SYNC_FLAG.key)
        ? createMirroredDocumentClient({ base: syncClient, feed: CHARACTER_MEMORIES_FEED, accountId: ownerId, store: documentMirrorRepo, isCurrent })
        : syncClient

      const { refused } = await synchronize({
        client,
        state: await documentSyncRepo.getState(SYNC_STATE_NAME, ownerId) ?? { documents: {} },
        isCurrent,
        saveState: state => documentSyncRepo.saveState(SYNC_STATE_NAME, ownerId, state),
        readLocal: () => splitMemories(snapshot.entries),
        readDeleted: state => deletedMemoryDocuments(state, splitMemories(snapshot.entries), new Set(snapshot.versions.keys())),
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
    search,
    catalog,
    explain,
    nativeRecall: computed(() => subnext.active),
    synchronizeNative,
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
