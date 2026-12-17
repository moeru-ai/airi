import type { Database } from '../../libs/db'
import type { CharacterCardService } from './character-cards'
import type { CharacterMemoryService } from './character-memories'
import type { ChatService } from './chats'

/**
 * Deletes and restores a character as one whole: the card, the memories of the card, and the chats with the card.
 *
 * The owner decided on 2026-12-06 that the chats and the memory of a character go and come back with the card. One
 * transaction does all of it, so a device that stops between two requests cannot leave half a character.
 * See `server/docs/ai/adr/2026-12-06-account-change-feed.md`, section 7.
 */
export function createCharacterLifecycleService(db: Database, cards: CharacterCardService, memories: CharacterMemoryService, chats: ChatService) {
  /**
   * Each write locks its rows before the account cursor. This write changes three kinds of rows, so it locks all of
   * them first, in one order: the card, the memory document, then the chats in id order.
   */
  async function lockCharacter(tx: Parameters<Parameters<Database['transaction']>[0]>[0], ownerId: string, cardId: string) {
    await cards.lockInTransaction(tx, ownerId, cardId)
    await memories.lockInTransaction(tx, ownerId, cardId)
    await chats.lockChatsOfCharacter(tx, ownerId, cardId)
  }

  return {
    /**
     * Deletes the card, its memories, and its chats. `revision` is the card revision that the deleting device saw.
     * Another device's later edit of the card wins, and nothing is deleted.
     */
    async deleteCharacter(ownerId: string, cardId: string, revision: number) {
      const outcome = await db.transaction(async (tx) => {
        await lockCharacter(tx, ownerId, cardId)
        const card = await cards.removeInTransaction(tx, ownerId, cardId, revision)
        // A retried deletion finds the card deleted and changes nothing else.
        if (!card)
          return undefined
        const memory = await memories.removeInTransaction(tx, ownerId, cardId)
        const chatPushes = await chats.deleteChatsOfCharacter(tx, ownerId, cardId)
        return { card, memory, chatPushes }
      })
      if (!outcome)
        return
      cards.publishOutcome(ownerId, outcome.card)
      memories.publishOutcome(ownerId, outcome.memory)
      chats.publishPushes(outcome.chatPushes)
    },

    /**
     * Restores a deleted card with the memories and the chats that its deletion deleted.
     *
     * @returns `false` when the card is not deleted, or its content is gone after the retention time.
     */
    async restoreCharacter(ownerId: string, cardId: string) {
      const outcome = await db.transaction(async (tx) => {
        await lockCharacter(tx, ownerId, cardId)
        const card = await cards.restoreInTransaction(tx, ownerId, cardId)
        if (!card)
          return undefined
        const memory = await memories.restoreInTransaction(tx, ownerId, cardId)
        const chatPushes = await chats.restoreChatsOfCharacter(tx, ownerId, cardId)
        return { card, memory, chatPushes }
      })
      if (!outcome)
        return false
      cards.publishOutcome(ownerId, outcome.card)
      memories.publishOutcome(ownerId, outcome.memory)
      chats.publishPushes(outcome.chatPushes)
      return true
    },
  }
}

export type CharacterLifecycleService = ReturnType<typeof createCharacterLifecycleService>
