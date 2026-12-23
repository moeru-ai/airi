import type { TrashItem } from '../types/trash'

import { errorMessageFrom } from '@moeru/std'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref } from 'vue'

import { onTrashChanged, trashRepo } from '../database/repos/trash.repo'
import { useCharacterTrash } from './character/trash'

/** Windows read the same recycle bin. The chat leader and Settings can request expiry at the same time. */
export const useTrashStore = defineStore('trash', () => {
  const characters = useCharacterTrash()
  const items = ref<TrashItem[]>([])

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
          return await characters.restore(item.itemId)
      }
    }
    finally {
      await load()
    }
  }

  let purging: Promise<void> | undefined

  function purgeExpired(now = new Date()) {
    purging ??= characters.purgeExpired(now)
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
