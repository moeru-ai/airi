import type { MemorySyncSnapshot } from '../database/repos/memory.repo'
import type { MemoryEntry, MemoryErasureCommit, MemorySource, MemoryWrite, MemoryWritePlan } from '../types/memory'

import { errorMessageFrom } from '@moeru/std'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { v7 as uuidv7 } from 'uuid'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'

import { documentMirrorRepo } from '../database/repos/account-sync.repo'
import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { scrubMemorySyncCopies } from '../database/repos/memory-sync.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { CHARACTER_MEMORIES_FEED, createMirroredDocumentClient } from '../libs/account-sync/document-feed'
import { authedFetch } from '../libs/auth-fetch'
import { ACCOUNT_SYNC_FLAG, MEMORY_SYNC_FLAG } from '../libs/feature-flags'
import { projectMemoryIndex } from '../libs/memory-index'
import { pendingErasure, planMemoryRedactions } from '../libs/memory-redaction'
import { createMemoryErasureClient, createMemorySyncClient, deletedMemoryDocuments, memoryChangesOf, splitMemories, synchronizeMemoryDocuments } from '../libs/memory-sync'
import { SERVER_URL } from '../libs/server'
import { SyncRunner, watchSyncTriggers } from '../libs/sync-runner'
import { useAuthStore } from './auth'
import { useChatSessionStore } from './chat/session-store'
import { useFeatureFlagsStore } from './feature-flags'
import { useProfilesStore } from './profiles'
import { useSyncPreferencesStore } from './sync-preferences'

// The settings that this module reads and writes.
defineProfileSetting('memory', 'enabled', { syncGroup: 'preferences' })

const MEMORIES_PATH = '/api/v1/character-memories'
/** One sync run at a time for all windows. A reset takes it too, so a run cannot save a state from before the reset. */
const SYNC_LOCK_NAME = 'airi:memory-sync'

/**
 * Each window reads its own snapshot from IndexedDB. A broadcast invalidates other windows after a write.
 * Characters can read general memories but need owner approval to share or change them.
 * The device keeps history and source quotes locally. The characters sync setting controls account updates.
 */
export const useMemoryStore = defineStore('memory', () => {
  const enabled = useProfileSetting<boolean>('memory.enabled', true)
  const allEntries = ref<MemoryEntry[]>([])
  const entries = computed(() => allEntries.value.filter(entry => !entry.disabled))
  const disabledEntries = computed(() => allEntries.value.filter(entry => entry.disabled))
  const pendingErasureCount = ref(0)
  const loadFailed = ref(false)
  const privacyVersion = ref(0)
  watch(enabled, (value) => {
    if (!value)
      privacyVersion.value++
  }, { flush: 'sync' })
  const { data: changed, post } = useBroadcastChannel<string[], string[]>({ name: 'airi:memory' })
  let pendingLoad: Promise<void> = Promise.resolve()

  // Keep reads in order so a slow snapshot cannot undo a pause or erasure.
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      const previous = allEntries.value
      const loaded = await memoryRepo.list()
      const state = new Map(loaded.map(entry => [entry.id, entry.disabled ? entry.updatedAt : false]))
      const known = new Set(previous.map(entry => entry.id))
      if (previous.some(entry => state.get(entry.id) !== (entry.disabled ? entry.updatedAt : false)) || loaded.some(entry => entry.disabled && !known.has(entry.id)))
        privacyVersion.value++
      allEntries.value = loaded
      loadFailed.value = false
    }).catch((error) => {
      // The stored data can already exclude a memory that this window still projects.
      privacyVersion.value++
      loadFailed.value = true
      allEntries.value = []
      throw error
    })
    return pendingLoad
  }

  /** Wait for all previously requested reads before interpreting an empty index. */
  function ready() {
    return pendingLoad
  }

  async function publish(ids: string[]) {
    try {
      await load()
    }
    finally {
      post(ids)
    }
  }

  /** Project the last local snapshot. Paused entries never reach a character's index. */
  function indexFor(personaId: string, query?: string, maxBytes?: number) {
    return projectMemoryIndex(entries.value, personaId, { query, maxBytes })
  }

  /** Reads an entry that the persona can see by its id: one of its own, or a general one. */
  function read(id: string, personaId: string) {
    return entries.value.find(entry => entry.id === id && (!entry.persona || entry.persona === personaId))
  }

  /** An unversioned write to a general entry creates a separate card memory. */
  async function write(input: MemoryWrite, personaId: string, source?: MemorySource, expectedVersion?: number) {
    const entry = await memoryRepo.write(input, personaId, Date.now(), source, expectedVersion)
    if (!entry)
      return undefined
    await publish([entry.id])
    return entry
  }

  async function writeBatch(plans: MemoryWritePlan[], personaId: string) {
    const saved = await memoryRepo.writeBatch(plans, personaId, Date.now())
    if (saved?.length)
      await publish(saved.map(entry => entry.id))
    return saved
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

  /** Preserve general history across an approved rewrite. Forgetting pauses rather than erases. */
  async function changeGeneral(changes: Array<{ ids: string[], description: string | null, body: string | null }>) {
    const versions = new Map(entries.value.filter(entry => !entry.persona).map(entry => [entry.id, entry.updatedAt]))
    await memoryRepo.changeGeneral(changes, versions)
    await publish(changes.flatMap(change => change.ids))
  }

  /** Makes a card's memory general, so every card reads it. */
  async function makeGeneral(entry: Pick<MemoryEntry, 'id' | 'updatedAt'>) {
    if (!await memoryRepo.makeGeneral(entry.id, Date.now(), entry.updatedAt))
      throw new Error('The memory changed. Request fresh approval.')
    await publish([entry.id])
  }

  /** Removes one entry from Settings. */
  async function remove(entry: Pick<MemoryEntry, 'id'>) {
    await memoryRepo.remove([entry.id], Date.now())
    await publish([entry.id])
  }

  /** Pause and resume without losing the owner's evidence. A character can only pause its own entries. */
  async function setDisabled(id: string, disabled: boolean, personaId?: string, expectedVersion?: number) {
    if (!await memoryRepo.setDisabled(id, disabled, Date.now(), personaId, expectedVersion))
      return false
    await publish([id])
    return true
  }

  async function forget(id: string, personaId: string, expectedVersion: number) {
    return setDisabled(id, true, personaId, expectedVersion)
  }

  /**
   * Deletes the entries on this device. The copies in the account stay: the sync state goes too, so the next run reads
   * the account as a new device does, and does not send the missing entries as removals.
   */
  async function resetState() {
    enabled.reset()
    await navigator.locks.request(SYNC_LOCK_NAME, async () => {
      await memoryRepo.replace([])
      await documentSyncRepo.removeStates(CHARACTER_MEMORIES_FEED.name)
    })
    await publish([])
  }

  /** Replaces local entries and returns an undo action for this import. Both operations keep the copies in the account. */
  async function restoreState(state: { enabled: boolean, entries: MemoryEntry[] }) {
    await ready()
    return navigator.locks.request(SYNC_LOCK_NAME, async () => {
      let previousEnabled: boolean | undefined
      const ids = state.entries.map(entry => entry.id)
      const undo = await memoryRepo.replace(state.entries)
      async function rollback() {
        await undo()
        if (previousEnabled !== undefined && enabled.value === state.enabled)
          enabled.value = previousEnabled
        await publish(ids)
      }
      try {
        await documentSyncRepo.removeStates(CHARACTER_MEMORIES_FEED.name)
        previousEnabled = enabled.value
        enabled.value = state.enabled
        await publish(ids)
      }
      catch (error) {
        try {
          await rollback()
        }
        catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Memory restore and rollback failed.')
        }
        throw error
      }
      return () => navigator.locks.request(SYNC_LOCK_NAME, rollback)
    })
  }

  function reload() {
    void load().catch(error => console.warn('[memory] Failed to read the entries:', errorMessageFrom(error)))
  }
  const authStore = useAuthStore()
  const profilesStore = useProfilesStore()
  // A crash can interrupt cleanup after the markers commit. Queue recovery before any writes take this lock.
  const startupOwner = profilesStore.activeProfile.boundAccountId
  if (startupOwner) {
    pendingLoad = navigator.locks.request(SYNC_LOCK_NAME, async () => {
      if (!profilesStore.canSyncAccount(startupOwner))
        return
      await scrubMemorySyncCopies(startupOwner, await memoryRepo.listErasedIds())
    }).catch(error => console.warn('[memory] Failed to recover local erasures:', errorMessageFrom(error)))
  }
  watch(changed, reload)
  reload()

  const syncPreferences = useSyncPreferencesStore()
  const featureFlags = useFeatureFlagsStore()
  const cloudSyncEnabled = computed(() => featureFlags.isEnabled(MEMORY_SYNC_FLAG.key) && syncPreferences.isEnabled('characters'))
  const useMirror = computed(() => featureFlags.isEnabled(ACCOUNT_SYNC_FLAG.key))
  const syncGeneration = shallowRef(new AbortController())
  let refreshMirror = true
  watch([cloudSyncEnabled, useMirror, () => authStore.sessionVersion, () => authStore.isSessionVerified, () => authStore.userId], () => {
    syncGeneration.value.abort()
    syncGeneration.value = new AbortController()
    refreshMirror = true
    pendingErasureCount.value = 0
  }, { flush: 'sync' })

  async function publishErasure(accountId: string, ids: ReadonlySet<string>) {
    try {
      await publish([...ids])
    }
    finally {
      if (accountId !== 'local')
        await scrubMemorySyncCopies(accountId, ids)
    }
  }

  /** Never let a sync plan that read the previous values run across an owner-confirmed erasure. */
  async function eraseConfirmed(
    ids: string[],
    versions: Map<string, number>,
    applySources?: (commit: MemoryErasureCommit) => Promise<boolean>,
    beforeCommit?: () => Promise<boolean>,
  ) {
    const ownerId = authStore.userId
    const ownerVersion = authStore.sessionVersion
    return navigator.locks.request(SYNC_LOCK_NAME, async () => {
      // A signed-out profile still owns the local sync records from its last session.
      const accountId = profilesStore.activeProfile.boundAccountId ?? ownerId
      let selected: ReadonlySet<string> = new Set()
      const applied = await memoryRepo.erase(ids, versions, applySources, undefined, async (members) => {
        if (beforeCommit && !await beforeCommit())
          return false
        if (ownerId !== authStore.userId || ownerVersion !== authStore.sessionVersion)
          return false
        if (profilesStore.switching || profilesStore.isStale)
          return false
        if (ownerId !== 'local' && ownerId !== accountId)
          return false
        if (accountId !== 'local' && !profilesStore.canSyncAccount(accountId))
          return false
        // Include merged entries that this window has not loaded yet.
        selected = members
        privacyVersion.value++
        return true
      })
      if (!applied)
        return false
      if (ownerId !== 'local' && ownerVersion === authStore.sessionVersion && authStore.userId === ownerId && cloudSyncEnabled.value)
        pendingErasureCount.value += selected.size
      await publishErasure(accountId, selected)
      return true
    })
  }

  /**
   * Compares the entries with the account and exchanges the changes. A failed run sends the same changes again on the
   * next run. A user without an account never sends a request.
   */
  async function runSynchronization(ownerId: string) {
    // During a sign-in, `userId` still names the previous account while requests send the new token.
    if (ownerId === 'local' || !cloudSyncEnabled.value || !authStore.isSessionVerified || !profilesStore.canSyncAccount(ownerId))
      return
    const sessionVersion = authStore.sessionVersion
    const { signal } = syncGeneration.value
    const isCurrent = () => !signal.aborted && cloudSyncEnabled.value && authStore.isSessionVerified
      && authStore.userId === ownerId && authStore.sessionVersion === sessionVersion && profilesStore.canSyncAccount(ownerId)
    if (!await profilesStore.ensureAccountProfile(ownerId))
      return
    if (!isCurrent())
      return
    await ready()

    await navigator.locks.request(SYNC_LOCK_NAME, { signal }, async () => {
      if (!isCurrent())
        return
      const requests = { serverUrl: SERVER_URL, path: MEMORIES_PATH, fetch: authedFetch, signal }
      const syncClient = createMemorySyncClient(requests)
      // `synchronize` reads the device in the same task as it applies a change, so keep what the device holds here.
      let snapshot: MemorySyncSnapshot = await memoryRepo.readForSync()

      // With the account sync, the change feed keeps a mirror of the account documents, and a run reads it
      // instead of the full list.
      const client = useMirror.value
        ? createMirroredDocumentClient({ base: syncClient, feed: CHARACTER_MEMORIES_FEED, accountId: ownerId, store: documentMirrorRepo, isCurrent, forceRefresh: refreshMirror })
        : syncClient

      const { refused } = await synchronizeMemoryDocuments({
        client,
        reportPending: (count) => {
          if (isCurrent())
            pendingErasureCount.value = count
        },
        erasureClient: createMemoryErasureClient(requests),
        mirror: { store: documentMirrorRepo, ownerId },
        erased: snapshot.erased,
        async applyErased(ids) {
          const incoming = new Set(ids)
          for (const entry of snapshot.entries) {
            if (entry.mergedIds?.some(member => incoming.has(member)))
              incoming.add(entry.id)
          }
          const facts = snapshot.entries.filter(entry => incoming.has(entry.id))
          const pending = new Map<string, MemoryEntry>()
          const sessions = facts.length ? useChatSessionStore() : undefined
          const original = await sessions?.listMemoryMessages() ?? []
          const projected = original.map(session => ({ ...session }))
          for (const fact of facts) {
            const plan = planMemoryRedactions(fact, projected, false)
            const unresolved = pendingErasure(fact, plan)
            if (unresolved)
              pending.set(fact.id, unresolved)
            for (const change of plan.applyExact()) {
              const session = projected.find(item => item.sessionId === change.sessionId)
              if (session)
                session.messages = change.after
            }
          }
          const changes = projected.flatMap((session, index) => {
            const before = original[index]!.messages
            return session.messages === before ? [] : [{ ...session, before, after: session.messages }]
          })
          if (!isCurrent())
            return
          if (facts.length)
            privacyVersion.value++
          let selected: ReadonlySet<string> = incoming
          const applied = await memoryRepo.erase([...incoming], snapshot.versions, sessions && changes.length
            ? async commit => isCurrent() && sessions.applyMemoryRedactions(changes, commit)
            : undefined, pending, async (members) => {
            selected = members
            return isCurrent()
          })
          if (!applied)
            throw new Error('The memory source changed during synchronization.')
          await publishErasure(ownerId, selected)
          snapshot = await memoryRepo.readForSync()
          return snapshot.erased
        },
        state: await documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, ownerId) ?? { documents: {} },
        isCurrent,
        saveState: state => documentSyncRepo.saveState(CHARACTER_MEMORIES_FEED.name, ownerId, state),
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
      if (isCurrent()) {
        refreshMirror = false
        pendingErasureCount.value = 0
      }
      if (refused.length > 0)
        console.warn('[memory-sync] The server refused the memories of these cards. They stay on this device:', refused)
    }).catch((error) => {
      if (!signal.aborted || error !== signal.reason)
        throw error
    })
  }

  const syncRunner = new SyncRunner(() => runSynchronization(authStore.userId), {
    onError: error => console.error('[memory-sync] Synchronization failed:', errorMessageFrom(error)),
  })
  onScopeDispose(() => {
    syncRunner.dispose()
    syncGeneration.value.abort()
  })

  const synchronizeMemories = syncRunner.request.bind(syncRunner)

  watchSyncTriggers(synchronizeMemories, {
    sources: [syncGeneration],
    changes: allEntries,
  })

  return {
    enabled,
    entries,
    allEntries: computed(() => allEntries.value),
    disabledEntries,
    privacyVersion,
    setDisabled,
    pendingErasureCount,
    eraseConfirmed,
    ready,
    loadFailed,
    reload: load,
    indexFor,
    read,
    write,
    writeBatch,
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
