import type { TrashItem } from '../types/trash'

import { errorMessageFrom } from '@moeru/std'
import { isAfter } from 'date-fns'
import { defineStore, storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref } from 'vue'

import { memoryRepo } from '../database/repos/memory.repo'
import { onTrashChanged, trashRepo, withTrashItemLock } from '../database/repos/trash.repo'
import { trashExpiresAt } from '../libs/trash-retention'
import { useAuthStore } from './auth'
import { useChatSessionStore } from './chat/session-store'
import { useMemoryStore } from './memory'
import { useAiriCardStore } from './modules/airi-card'

/**
 * The recycle bin of this device. A deleted item stays here for `TRASH_RETENTION_DAYS` days, and the owner can
 * restore it. Each kind of item restores and purges through its owning store.
 *
 * Use when:
 * - Settings lists or restores recently deleted items.
 * - The chat leader purges expired items at start.
 *
 * Expects:
 * - The owning store puts an item in the recycle bin when it deletes the item. For a character, that is the card store.
 *
 * Returns:
 * - The items, the ids of deleted characters, and actions that load, restore, and purge items.
 */
export const useTrashStore = defineStore('trash', () => {
  const cardStore = useAiriCardStore()
  const { userId, sessionVersion } = storeToRefs(useAuthStore())

  const items = ref<TrashItem[]>([])

  function signedInUserId() {
    return userId.value && userId.value !== 'local' ? userId.value : undefined
  }

  /** The ids of characters in the recycle bin. Their chats and memories stay stored, and lists hide them. */
  const deletedCharacterIds = computed(() => new Set(items.value.filter(item => item.kind === 'character').map(item => item.itemId)))

  let pendingLoad: Promise<unknown> = Promise.resolve()

  /** Reads the recycle bin again, after the reads that started before. An older read then cannot replace a newer list. */
  function load() {
    const next = pendingLoad.catch(() => {}).then(async () => {
      items.value = await trashRepo.list()
      return items.value
    })
    pendingLoad = next
    return next
  }

  /** Brings an item back. Resolves to `false` when the recycle bin no longer has it. */
  async function restore(item: Pick<TrashItem, 'kind' | 'itemId'>) {
    try {
      switch (item.kind) {
        case 'character':
          // A purge of the same character that already started finishes first. The restore then finds no record.
          return await withTrashItemLock('character', item.itemId, async () =>
            !!await trashRepo.get('character', item.itemId) && await cardStore.restoreCardFromTrash(item.itemId))
      }
    }
    finally {
      await load()
    }
  }

  /**
   * Deletes a character for good: its chats of the current account, with their cloud copies, and its memories.
   * A card that came back in the meantime, for example from another device, keeps its chats and memories.
   */
  async function purgeCharacter({ itemId: characterId, deletedAt }: TrashItem<'character'>, ownerId: string | undefined, version: number) {
    // Sync can restore the card or start a new retention period while the purge waits.
    async function sameDeletion() {
      const item = await trashRepo.get('character', characterId)
      if (ownerId !== signedInUserId() || version !== sessionVersion.value)
        throw new Error('The account changed during character deletion.')
      return item?.deletedAt === deletedAt
    }

    // A restore of the same character waits until the purge ends, so it cannot bring back a card without its data.
    await withTrashItemLock('character', characterId, async () => {
      // A restore can have finished while this purge waited for the lock.
      if (!await sameDeletion())
        return
      if (!cardStore.cards.has(characterId)) {
        if (!await cardStore.canPurgeCard(characterId) || !await sameDeletion() || cardStore.cards.has(characterId))
          return
        // Only a purge needs the chats and memories. Pages that list the recycle bin must not start the chat sessions.
        const chatSessions = useChatSessionStore()
        const memory = useMemoryStore()
        await chatSessions.deleteCharacterSessions(characterId)

        // Read persisted versions, including paused entries. Pending source edits stay under their existing erasure markers.
        const { entries } = await memoryRepo.readForSync()
        const versions = new Map(entries.filter(entry => entry.persona === characterId).map(entry => [entry.id, entry.updatedAt]))
        if (!await sameDeletion() || cardStore.cards.has(characterId))
          return
        if (versions.size && !await memory.eraseConfirmed([...versions.keys()], versions))
          throw new Error('A memory changed during character deletion.')
        if (!await sameDeletion())
          return
      }
      await trashRepo.remove('character', characterId)
    })
  }

  let purging: Promise<void> | undefined

  async function purgeExpiredItems(now: Date) {
    const ownerId = signedInUserId()
    const version = sessionVersion.value
    const expired = (await trashRepo.list()).filter(item => !isAfter(trashExpiresAt(item), now))
    if (!expired.length)
      return
    if (ownerId)
      await cardStore.synchronizeCards()
    for (const item of expired) {
      switch (item.kind) {
        case 'character':
          await purgeCharacter(item, ownerId, version)
          break
      }
    }
  }

  /**
   * Deletes expired items on chat startup and when Settings opens the recycle bin.
   *
   * With an account, the card synchronization runs first. A character that another device restored then comes back
   * before this device deletes its chats.
   */
  function purgeExpired(now = new Date()) {
    purging ??= purgeExpiredItems(now)
      .finally(async () => {
        await load()
      })
      .finally(() => {
        purging = undefined
      })
    return purging
  }

  /** Deletes every item. Only deleting all data uses it. Chats and memories are deleted by their own resets. */
  async function resetState() {
    await trashRepo.clear()
    await load()
  }

  function reload() {
    void load().catch(error => console.warn('[trash] Failed to read the recycle bin:', errorMessageFrom(error)))
  }
  // A synchronization run or another window can change the recycle bin. Read it again after each change.
  onScopeDispose(onTrashChanged(reload))
  reload()

  return {
    items: computed(() => items.value),
    deletedCharacterIds,
    load,
    restore,
    purgeExpired,
    resetState,
  }
})
