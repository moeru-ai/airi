import type { DocumentSyncCategory, SyncCategory, SyncChangeSet, SyncChangesResponse, SyncChat, SyncMessage } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'
import type { SyncMetrics } from '../../otel'
import type { Transaction } from './account-changes'
import type { ChatService } from './chats'
import type { createFieldSyncStore } from './field-sync'
import type { SyncSurface } from './sync-observability'

import { Buffer } from 'node:buffer'

import { createConflictError } from '@proj-airi/backend-shared/http'
import { documentChangeSetKeys, emptyDocumentChanges } from '@proj-airi/server-sdk-shared'
import { and, eq, inArray } from 'drizzle-orm'

import { accountSyncCursors } from '../../schemas/account-changes'
import { chatMembers } from '../../schemas/chats'
import { readChanges } from './account-changes'
import { revokedSyncChat } from './chats'

/** A response stops before this size, so it stays near the 1 MB that a request body can have. */
const FEED_MAX_RESPONSE_BYTES = 900 * 1024

/**
 * Hydrate change rows in bounded groups so a history of large messages does not load an entire
 * 1,000-row page into memory before the response byte budget stops the page.
 */
export const FEED_HYDRATION_BATCH_SIZE = 32

export const FEED_DEFAULT_LIMIT = 500
export const FEED_MAX_LIMIT = 1000

export interface ReadFeedOptions {
  /** The cursor of the last response. Zero reads everything. */
  since: number
  limit?: number
  /** Leaves out the other kinds of data. */
  categories?: readonly SyncCategory[]
  /** The app that reads, for the metrics only. */
  surface?: SyncSurface
}

/**
 * Records how far the device was behind at the read, and what the page returned. A device that sends a cursor of the
 * account is behind by the changes after it. Labels hold no account, chat, or item id.
 */
function recordFeedRead(metrics: SyncMetrics | undefined, read: { since: number, upTo: number, surface: SyncSurface, changes: Required<SyncChangeSet> }) {
  if (!metrics)
    return
  const surface = { 'airi.app.surface': read.surface }
  metrics.feedLag.record(Math.max(0, read.upTo - read.since), { ...surface, 'airi.sync.read.start': read.since === 0 ? 'initial' : 'incremental' })
  for (const [key, items] of Object.entries(read.changes)) {
    if (items.length > 0)
      metrics.feedItems.add(items.length, { ...surface, 'airi.sync.change_set': key })
  }
}

/** The keys of `SyncChangeSet` that a source fills. Chats and messages have their own reads. */
type FeedSourceKey = Exclude<keyof SyncChangeSet, 'chats' | 'messages'>
type FeedSourceItem<K extends FeedSourceKey> = NonNullable<SyncChangeSet[K]>[number]

/**
 * A kind of data besides chats whose items the feed returns: a field-sync kind of documents, or the account files.
 * Each item comes from the domain table, by the ids of the change rows.
 */
export interface FeedSource<K extends FeedSourceKey = FeedSourceKey> {
  category: Exclude<SyncCategory, 'chat' | 'message'>
  changeSetKey: K
  /** The items with these ids, deleted items too. It runs in the transaction of the feed read. */
  readItems: (tx: Transaction, ownerId: string, ids: string[]) => Promise<FeedSourceItem<K>[]>
  /** Gives each item without a change row one. A kind whose every write records a row leaves it out. */
  backfillChanges?: (tx: Transaction, ownerId: string) => Promise<void>
  /** Runs before the transaction of the feed read, for example to move older data of the account into the kind. */
  prepare?: (ownerId: string) => Promise<void>
}

/** The feed source of each field-sync kind of documents. */
export function documentFeedSources(kinds: readonly { category: DocumentSyncCategory, store: Pick<ReturnType<typeof createFieldSyncStore>, 'readSyncDocuments' | 'backfillChanges' | 'prepare'> }[]): FeedSource[] {
  return kinds.map(({ category, store }) => ({
    category,
    changeSetKey: documentChangeSetKeys[category],
    readItems: (tx, ownerId, ids) => store.readSyncDocuments(tx, ownerId, ids),
    backfillChanges: (tx, ownerId) => store.backfillChanges(tx, ownerId),
    prepare: ownerId => store.prepare(ownerId),
  }))
}

/**
 * Reads the changes of an account after a cursor, with the current content of each changed item.
 *
 * The change rows name the items, and the domain tables hold the content. So a page shows each item as it is at the
 * time of the request, and the feed never disagrees with the domain routes.
 * See `server/docs/ai/adr/2026-12-06-account-change-feed.md`.
 */
export function createSyncFeedService(db: Database, chatService: ChatService, sources: readonly FeedSource[] = [], metrics?: SyncMetrics) {
  const sourceByCategory = new Map<SyncCategory, FeedSource>(sources.map(source => [source.category, source]))

  return {
    async readChanges(userId: string, options: ReadFeedOptions): Promise<SyncChangesResponse> {
      const limit = Math.min(options.limit ?? FEED_DEFAULT_LIMIT, FEED_MAX_LIMIT)

      // Outside the feed transaction: a source that moves data takes the locks of its own writes first.
      for (const source of sources) {
        if (!options.categories || options.categories.includes(source.category))
          await source.prepare?.(userId)
      }

      return db.transaction(async (tx) => {
        let [account] = await tx
          .select({ cursor: accountSyncCursors.cursor, backfilledAt: accountSyncCursors.backfilledAt })
          .from(accountSyncCursors)
          .where(eq(accountSyncCursors.ownerId, userId))
        const wantsMessages = !options.categories || options.categories.includes('message')
        // Before any cursor lock: the backfills below lock the cursor and then update member rows.
        if (!account?.backfilledAt || wantsMessages)
          await chatService.lockFeedMemberships(tx, userId, { onlyPending: Boolean(account?.backfilledAt) })
        if (!account?.backfilledAt) {
          await chatService.backfillAccountChanges(tx, userId)
          ;[account] = await tx
            .select({ cursor: accountSyncCursors.cursor, backfilledAt: accountSyncCursors.backfilledAt })
            .from(accountSyncCursors)
            .where(eq(accountSyncCursors.ownerId, userId))
        }

        // Each document without a change row gets one. The chat backfill marks the account once, and a document can
        // be from before the feed while another document of the account already has a row, so each read checks.
        let backfilledDocuments = false
        for (const source of sources) {
          if (!source.backfillChanges || (options.categories && !options.categories.includes(source.category)))
            continue
          await source.backfillChanges(tx, userId)
          backfilledDocuments = true
        }
        if (backfilledDocuments) {
          ;[account] = await tx
            .select({ cursor: accountSyncCursors.cursor, backfilledAt: accountSyncCursors.backfilledAt })
            .from(accountSyncCursors)
            .where(eq(accountSyncCursors.ownerId, userId))
        }

        // The cursor of a client is never ahead of its account, except after the account lost its change rows.
        if (options.since > account.cursor)
          throw createConflictError('The cursor is not from this account. Read the changes from 0.', { code: 'SYNC_RESET_REQUIRED' })

        let hasPendingBackfill = false
        if (wantsMessages) {
          hasPendingBackfill = await chatService.backfillJoinedChatMessages(tx, userId, limit)
          ;[account] = await tx
            .select({ cursor: accountSyncCursors.cursor, backfilledAt: accountSyncCursors.backfilledAt })
            .from(accountSyncCursors)
            .where(eq(accountSyncCursors.ownerId, userId))
        }

        // A row that moves to a higher number during this read is after `upTo`, and the next page returns it.
        const upTo = account.cursor
        const rows = await readChanges(tx, userId, { since: options.since, upTo, limit: limit + 1, categories: options.categories })
        const page = rows.slice(0, limit)

        // The content of a chat that the user left is not readable, although its change rows stay.
        const chatIds = [...new Set(page.map(row => row.category === 'chat' ? row.entityId : row.parentId).filter(id => id !== null))]
        const memberships = chatIds.length > 0
          ? await tx
              .select({ chatId: chatMembers.chatId })
              .from(chatMembers)
              .where(and(inArray(chatMembers.chatId, chatIds), eq(chatMembers.memberType, 'user'), eq(chatMembers.userId, userId)))
          : []
        const readableChatIds = new Set(memberships.map(row => row.chatId))

        const changes: Required<SyncChangeSet> = { chats: [], messages: [], ...emptyDocumentChanges(), files: [], displayModels: [] }
        const readAt = new Date()
        let bytes = 0
        let lastSeq = options.since
        let cut = false
        // A page carries the chat of each message that it returns. A rename moves the change row of a chat after its
        // older messages, so a device that reads from zero can get the messages pages before the chat row.
        const returnedChatIds = new Set<string>()

        for (let start = 0; start < page.length && !cut; start += FEED_HYDRATION_BATCH_SIZE) {
          const batch = page.slice(start, start + FEED_HYDRATION_BATCH_SIZE)
          const batchChatIds = [...new Set(batch
            .map(row => row.category === 'chat' ? row.entityId : row.category === 'message' ? row.parentId : null)
            .filter((id): id is string => id !== null && readableChatIds.has(id) && !returnedChatIds.has(id)))]
          const batchMessageIds = batch
            .filter(row => row.category === 'message' && row.parentId !== null && readableChatIds.has(row.parentId))
            .map(row => row.entityId)

          const chats = batchChatIds.length > 0 ? await chatService.readSyncChats(tx, batchChatIds) : []
          const messages = batchMessageIds.length > 0 ? await chatService.readSyncMessages(tx, batchMessageIds) : []
          const chatsById = new Map(chats.map(chat => [chat.id, chat]))
          // A chat that the user left has a change row and no membership. The device drops it.
          for (const row of batch) {
            if (row.category === 'chat' && !readableChatIds.has(row.entityId))
              chatsById.set(row.entityId, revokedSyncChat(row.entityId, readAt))
          }
          const messagesById = new Map(messages.map(message => [message.id, message]))
          const itemsByCategory = new Map<SyncCategory, Map<string, { id: string }>>()
          for (const [category, source] of sourceByCategory) {
            const ids = batch.filter(row => row.category === category).map(row => row.entityId)
            if (ids.length === 0)
              continue
            const items: { id: string }[] = await source.readItems(tx, userId, ids)
            itemsByCategory.set(category, new Map(items.map(item => [item.id, item])))
          }

          for (const row of batch) {
            const category = row.category as SyncCategory
            const source = sourceByCategory.get(category)
            const item = source
              ? itemsByCategory.get(category)?.get(row.entityId)
              : row.category === 'chat' ? chatsById.get(row.entityId) : messagesById.get(row.entityId)
            // The chat of a message comes with the message, so the page holds what the device needs to store it.
            const parentChat = row.category === 'message' && item && !returnedChatIds.has((item as SyncMessage).chatId)
              ? chatsById.get((item as SyncMessage).chatId)
              : undefined
            const duplicateChat = row.category === 'chat' && returnedChatIds.has(row.entityId)
            if (item && !duplicateChat) {
              const size = Buffer.byteLength(JSON.stringify(item)) + (parentChat ? Buffer.byteLength(JSON.stringify(parentChat)) : 0)
              // The first item of a page is always returned, so a page always moves the cursor.
              if (bytes > 0 && bytes + size > FEED_MAX_RESPONSE_BYTES) {
                cut = true
                break
              }
              bytes += size
              if (parentChat) {
                changes.chats.push(parentChat)
                returnedChatIds.add(parentChat.id)
              }
              if (source) {
                (changes[source.changeSetKey] as { id: string }[]).push(item)
              }
              else if (row.category === 'chat') {
                changes.chats.push(item as SyncChat)
                returnedChatIds.add(row.entityId)
              }
              else {
                changes.messages.push(item as SyncMessage)
              }
            }
            lastSeq = row.seq
          }
        }

        const hasMore = cut || rows.length > limit || hasPendingBackfill
        recordFeedRead(metrics, { since: options.since, upTo, surface: options.surface ?? 'unknown', changes })
        return { cursor: hasMore ? lastSeq : upTo, hasMore, changes }
      })
    },
  }
}

export type SyncFeedService = ReturnType<typeof createSyncFeedService>
