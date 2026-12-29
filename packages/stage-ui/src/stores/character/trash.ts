import { isAfter } from 'date-fns'
import { getActivePinia, storeToRefs } from 'pinia'

import { memoryRepo } from '../../database/repos/memory.repo'
import { trashRepo, withTrashItemLock } from '../../database/repos/trash.repo'
import { trashExpiresAt } from '../../libs/trash-retention'
import { useAuthStore } from '../auth'
import { useChatSessionStore } from '../chat/session-store'
import { useMemoryStore } from '../memory'
import { useAiriCardStore } from '../modules/airi-card'
import { useProfilesStore } from '../profiles'

/**
 * Restore and expiry share a per-character lock across windows. A failed purge keeps its record for a retry.
 * Capture the owning Pinia before any wait, but start the chat and memory stores only for an actual purge.
 */
export function useCharacterTrash() {
  const pinia = getActivePinia()
  const cardStore = useAiriCardStore(pinia)
  const profiles = useProfilesStore(pinia)
  const { userId, sessionVersion } = storeToRefs(useAuthStore(pinia))

  function restore(id: string) {
    return withTrashItemLock('character', id, async () =>
      !!await trashRepo.get('character', id) && await cardStore.restoreCardFromTrash(id))
  }

  async function purgeExpired(now: Date) {
    const owner = userId.value
    const version = sessionVersion.value
    const expired = (await trashRepo.list()).filter(item => item.kind === 'character' && !isAfter(trashExpiresAt(item), now))
    if (!expired.length || profiles.switching || profiles.isStale)
      return
    if (owner && owner !== 'local')
      await cardStore.synchronizeCards()

    for (const { itemId: id, deletedAt } of expired) {
      // A remote restore can start a new retention period while the old purge waits.
      async function sameDeletion() {
        const record = await trashRepo.get('character', id)
        if (owner !== userId.value || version !== sessionVersion.value)
          throw new Error('The account changed during character deletion.')
        return !profiles.switching && !profiles.isStale && record?.deletedAt === deletedAt
      }

      async function stillDeleted() {
        return await sameDeletion() && !cardStore.cards.has(id)
      }

      await withTrashItemLock('character', id, async () => {
        if (!await sameDeletion())
          return
        if (cardStore.cards.has(id)) {
          await trashRepo.remove('character', id)
          return
        }
        if (!await cardStore.canPurgeCard(id) || !await stillDeleted())
          return

        const removed = await useChatSessionStore(pinia).deleteCharacterSessions(id, { deletedAt, owner, version })
        if (removed === null || !await stillDeleted())
          return

        // The visible index omits paused memories. Persisted versions also protect edits made in another window.
        const { entries } = await memoryRepo.readForSync()
        const versions = new Map(entries.filter(entry => entry.persona === id).map(entry => [entry.id, entry.updatedAt]))
        if (!await stillDeleted())
          return
        // Account sync can restore the character while the memory store waits for its write lock.
        if (versions.size && !await useMemoryStore(pinia).eraseConfirmed([...versions.keys()], versions, undefined, stillDeleted)) {
          if (!await stillDeleted())
            return
          throw new Error('A memory changed during character deletion.')
        }
        // Sync can add memories while the purge waits for the lock. Keep the record so the next purge includes them.
        const { entries: remaining } = await memoryRepo.readForSync()
        if (!remaining.some(entry => entry.persona === id) && await sameDeletion())
          await trashRepo.remove('character', id)
      })
    }
  }

  return { restore, purgeExpired }
}
