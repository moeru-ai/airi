import { prefixStorage } from 'unstorage'

import { storage } from '../storage'

const records = prefixStorage(storage, 'account-sync')
// unstorage normalizes `/` to `:` when listing keys, so use `:` consistently for prefix matching.
const cursorKey = (userId: string) => `cursor:${userId}`
const chatStatePrefix = (userId: string) => `chats:${userId}:`

/**
 * What the account holds of one chat, as this device last saw it. Each value is a hash of the compared content.
 *
 * A push sends the local items whose hash differs, and deletes the messages that are here and no longer on the
 * device. An account change with the hash of this record is one that the device already has.
 */
export interface ChatSyncState {
  chat?: string
  messages: Record<string, string>
}

/** The sync state of the account on this device: the feed cursor, and what the account holds of each chat. */
export const accountSyncRepo = {
  /** The feed cursor of the account. Zero means that the device has read nothing. */
  async getCursor(userId: string) {
    return await records.getItemRaw<number>(cursorKey(userId)) ?? 0
  },

  async saveCursor(userId: string, cursor: number) {
    await records.setItemRaw(cursorKey(userId), cursor)
  },

  async getChatState(userId: string, chatId: string): Promise<ChatSyncState> {
    return await records.getItemRaw<ChatSyncState>(`${chatStatePrefix(userId)}${chatId}`) ?? { messages: {} }
  },

  async saveChatState(userId: string, chatId: string, state: ChatSyncState) {
    await records.setItemRaw(`${chatStatePrefix(userId)}${chatId}`, state)
  },

  async removeChatState(userId: string, chatId: string) {
    await records.removeItem(`${chatStatePrefix(userId)}${chatId}`)
  },

  /** Drops what the device knows about the chats of the account. The next run compares each chat again. */
  async clearChatStates(userId: string) {
    const prefix = chatStatePrefix(userId)
    const keys = (await records.getKeys()).filter(key => key.startsWith(prefix))
    await Promise.all(keys.map(key => records.removeItem(key)))
  },
}
