import type { DocumentFeed, DocumentMirrorRecord, DocumentMirrorStore } from '../../libs/account-sync/document-feed'
import type { ItemMirrorRecord, ItemMirrorStore } from '../../libs/account-sync/item-mirror'

import { getBootLocalProfile } from '@proj-airi/stage-shared/storage'
import { prefixStorage } from 'unstorage'

import { withoutErasedMirrorFields } from '../../libs/memory-sync/erasures'
import { storage } from '../storage'
import { memoryRepo } from './memory.repo'

const records = prefixStorage(storage, 'account-sync')
// unstorage normalizes `/` to `:` when listing keys, so use `:` consistently for prefix matching.
const cursorKey = (userId: string) => `cursor:${userId}`
const chatStatePrefix = (userId: string) => `chats:${userId}:`
const documentMirrorKey = (feed: DocumentFeed, userId: string) => `documents:${feed.name}:${userId}`
const adoptedSessionsKey = (userId: string) => `adopted-sessions:${userId}`
const itemMirrorKey = (name: string, userId: string) => `items:${name}:${userId}`
const kindsKey = (userId: string) => `kinds:${userId}`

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

  /** The kinds that the last run of the account read. A kind that is new to the list reads the feed from the start. */
  async getKinds(userId: string) {
    return await records.getItemRaw<string[]>(kindsKey(userId)) ?? undefined
  },

  async saveKinds(userId: string, kinds: readonly string[]) {
    await records.setItemRaw(kindsKey(userId), [...kinds])
  },

  /** Whether the account sync already compared each session of the sync from before with the account. */
  async hasAdoptedSessions(userId: string) {
    return await records.getItemRaw<boolean>(adoptedSessionsKey(userId)) ?? false
  },

  async saveAdoptedSessions(userId: string) {
    await records.setItemRaw(adoptedSessionsKey(userId), true)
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
    // Without chat states, each session needs a comparison with the account again.
    await records.removeItem(adoptedSessionsKey(userId))
  },
}

/** The mirror of the documents of each field-sync feature, as the change feed delivered them. */
export const documentMirrorRepo: DocumentMirrorStore = {
  async get(feed, userId) {
    const key = documentMirrorKey(feed, userId)
    const read = async () => await records.getItemRaw<DocumentMirrorRecord>(key) ?? { ready: false, documents: {} }
    // Erasure cleanup must see an in-flight feed write that already read the previous markers.
    return feed.category === 'character-memory'
      ? navigator.locks.request(`airi:account-sync:${key}`, { mode: 'shared' }, read)
      : read()
  },

  async update(feed, userId, change) {
    const key = documentMirrorKey(feed, userId)
    // One lock for each mirror, across windows, so a write of the feed and a write of the feature never overlap.
    await navigator.locks.request(`airi:account-sync:${key}`, async () => {
      const record = await records.getItemRaw<DocumentMirrorRecord>(key) ?? { ready: false, documents: {} }
      // A stale snapshot or feed event can arrive before the account confirms an offline erasure.
      const erased = feed.category === 'character-memory' && getBootLocalProfile().boundAccountId === userId
        ? await memoryRepo.listErasedIds()
        : undefined
      const next = change(record)
      await records.setItemRaw(key, erased ? withoutErasedMirrorFields(next, erased) : next)
    })
  },
}

/** The mirror of the whole items of each kind, for example display models and providers, as the feed delivered them. */
export const itemMirrorRepo: ItemMirrorStore = {
  async get<Item>(name: string, userId: string) {
    return await records.getItemRaw<ItemMirrorRecord<Item>>(itemMirrorKey(name, userId)) ?? { ready: false, items: {} }
  },

  async update<Item>(name: string, userId: string, change: (record: ItemMirrorRecord<Item>) => ItemMirrorRecord<Item>) {
    const key = itemMirrorKey(name, userId)
    // One lock for each mirror, across windows, so a write of the feed and a write of the feature never overlap.
    await navigator.locks.request(`airi:account-sync:${key}`, async () => {
      const record = await records.getItemRaw<ItemMirrorRecord<Item>>(key) ?? { ready: false, items: {} }
      await records.setItemRaw(key, change(record))
    })
  },
}
