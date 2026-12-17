import type { BatchWriteChatsRequest, MessageRole, NewMessagesPayload, SendMessagesRequest, SyncChangeSet, SyncChangesEvent, SyncChat, SyncMessage, WireMessage } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'
import type { EngagementMetrics } from '../../otel'
import type { AccountChange, Transaction } from './account-changes'

import { useLogger } from '@guiiai/logg'
import { user as authUsers } from '@proj-airi/auth-shared'
import { createBadRequestError, createConflictError, createForbiddenError, createNotFoundError, createPayloadTooLargeError } from '@proj-airi/backend-shared/http'
import { isAfter, isEqual as isSameTime, min, parseISO } from 'date-fns'
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import { groupBy, isEqual } from 'es-toolkit'

import { accountChanges, accountSyncCursors } from '../../schemas/account-changes'
import { attachments } from '../../schemas/attachments'
import { nanoid } from '../../utils/id'
import { deleteAccountChanges, lockAccountCursor, recordChanges } from './account-changes'

import * as schema from '../../schemas/chats'

const logger = useLogger('chats')

type ChatType = 'private' | 'bot' | 'group' | 'channel'
type ChatMemberType = 'user' | 'character' | 'bot'

interface CreateChatPayload {
  id?: string
  type?: ChatType
  title?: string
  members?: { type: ChatMemberType, userId?: string, characterId?: string }[]
}

type PushMessage = SendMessagesRequest['messages'][number]

/**
 * The highest count of members of one chat, with its creator. Each user member gets a change record and an event for
 * each write of the chat, so the count has a limit.
 */
export const MAX_CHAT_MEMBERS = 50

/** Postgres takes at most 65,535 bind parameters per statement. */
const PG_IN_CHUNK_SIZE = 10_000

/** What one committed write sends to the devices of one user. */
export interface ChatSyncPush {
  userId: string
  event: Required<SyncChangesEvent>
  /** The event goes out with its cursors only, and the devices read the feed. For changes that are too many to send. */
  withoutContent?: boolean
}

/** Changes of one write that concern one account only, for example the account that joins or leaves a chat. */
interface AccountOnlyChanges {
  userId: string
  changes: AccountChange[]
  /** The chats to send to that account. */
  chats?: SyncChat[]
  withoutContent?: boolean
}

/** What a committed chat write gives to the socket layer. */
export interface ChatSyncOutcome {
  /** One `sync:changes` event for each user that the write concerns. */
  pushes: ChatSyncPush[]
  /**
   * `chat:new-messages` payloads for clients from before the change feed.
   * `chat:send-messages` sends its own payload, so only the REST writes fill this.
   */
  newMessages: Array<{ userIds: string[], payload: NewMessagesPayload }>
}

/** The items that one write changed in one chat. */
interface ChatWriteChange {
  chatId: string
  chatChanged: boolean
  messageIds: string[]
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for testing)
// ---------------------------------------------------------------------------

export function clampLimit(limit?: number): number {
  if (!limit || limit <= 0)
    return 100
  return Math.min(limit, 500)
}

/**
 * What the change feed returns for a chat that the account can no longer read, for example after the removal of the
 * user. It tells a device to drop the chat, and holds nothing of the chat.
 */
export function revokedSyncChat(chatId: string, at: Date): SyncChat {
  const time = at.toISOString()
  return { id: chatId, type: 'group', title: null, members: [], pinnedAt: null, archivedAt: null, metadata: null, createdAt: time, updatedAt: time, deletedAt: time }
}

export function resolveSenderId(role: string, userId: string): string | null {
  if (role === 'user' || role === 'assistant')
    return userId
  return null
}

// ---------------------------------------------------------------------------
// Service factory
// ---------------------------------------------------------------------------

export function createChatService(db: Database, metrics?: EngagementMetrics | null, options?: {
  inChunkSize?: number
  /**
   * The change rows that one write can record over all member accounts. A message in a chat with many members records
   * one row for each member. The app reads it from ConfigKV, so an operator can change it without a deploy.
   */
  maxChangeRowsPerWrite?: () => Promise<number>
}) {
  const inChunkSize = options?.inChunkSize ?? PG_IN_CHUNK_SIZE
  // ---- internal helpers ---------------------------------------------------

  async function verifyMembership(tx: Transaction, chatId: string, userId: string) {
    const chat = await tx.query.chats.findFirst({
      where: and(eq(schema.chats.id, chatId), isNull(schema.chats.deletedAt)),
    })
    if (!chat)
      throw createNotFoundError('Chat not found')

    const member = await tx.query.chatMembers.findFirst({
      where: and(
        eq(schema.chatMembers.chatId, chatId),
        eq(schema.chatMembers.memberType, 'user'),
        eq(schema.chatMembers.userId, userId),
      ),
    })
    if (!member) {
      logger.withFields({ userId, chatId }).warn('User not a member of chat, forbidden')
      throw createForbiddenError()
    }

    return chat
  }

  /** Throws unless each attachment id is a ready attachment of the user. */
  async function verifyAttachments(tx: Transaction, userId: string, mediaIds: string[]) {
    const attachmentIds = [...new Set(mediaIds)]
    if (attachmentIds.length === 0)
      return
    let ownedCount = 0
    for (let start = 0; start < attachmentIds.length; start += inChunkSize) {
      const ownedAttachments = await tx
        .select({ id: attachments.id })
        .from(attachments)
        .where(and(
          inArray(attachments.id, attachmentIds.slice(start, start + inChunkSize)),
          eq(attachments.ownerId, userId),
          eq(attachments.state, 'ready'),
        ))
      ownedCount += ownedAttachments.length
    }
    if (ownedCount !== attachmentIds.length)
      throw createBadRequestError('Messages can reference only ready attachments owned by the sender')
  }

  /**
   * The chats of the owner whose character member is `cardId`, locked in id order. `deleted: true` reads the chats
   * that the deletion of that card deleted, `deleted: false` the live chats.
   */
  async function chatsOfCharacter(tx: Transaction, ownerId: string, cardId: string, options: { deleted: boolean }) {
    const owned = tx.select({ chatId: schema.chatMembers.chatId }).from(schema.chatMembers)
      .where(and(eq(schema.chatMembers.memberType, 'user'), eq(schema.chatMembers.userId, ownerId)))
    const ofCard = tx.select({ chatId: schema.chatMembers.chatId }).from(schema.chatMembers)
      .where(and(eq(schema.chatMembers.memberType, 'character'), eq(schema.chatMembers.characterId, cardId)))
    const rows = await tx.select({ id: schema.chats.id }).from(schema.chats)
      .where(and(
        inArray(schema.chats.id, owned),
        inArray(schema.chats.id, ofCard),
        options.deleted ? eq(schema.chats.deletedWithCardId, cardId) : isNull(schema.chats.deletedAt),
      ))
      .orderBy(asc(schema.chats.id))
      .for('update')
    return rows.map(row => row.id)
  }

  const outcomeListeners = new Set<(outcome: ChatSyncOutcome) => void>()

  /** Sends the events of a committed write, and gives back its result. */
  function publishAndReturn<T>({ result, pushes }: { result: T, pushes: ChatSyncPush[] }) {
    emitOutcome({ pushes, newMessages: [] })
    return result
  }

  function emitOutcome(outcome: ChatSyncOutcome) {
    if (outcome.pushes.length === 0 && outcome.newMessages.length === 0)
      return
    for (const listener of outcomeListeners)
      listener(outcome)
  }

  /** The chats with these ids in the shape of the change feed, deleted chats too. */
  async function readSyncChats(tx: Transaction, chatIds: string[]): Promise<SyncChat[]> {
    if (chatIds.length === 0)
      return []
    const rows = await tx.select().from(schema.chats).where(inArray(schema.chats.id, chatIds))
    const members = await tx.select().from(schema.chatMembers).where(inArray(schema.chatMembers.chatId, chatIds))
    const membersByChatId = groupBy(members, member => member.chatId)
    return rows.map(row => ({
      id: row.id,
      type: row.type,
      title: row.title,
      members: (membersByChatId[row.id] ?? []).map(member => ({ memberType: member.memberType, userId: member.userId, characterId: member.characterId })),
      pinnedAt: row.pinnedAt?.toISOString() ?? null,
      archivedAt: row.archivedAt?.toISOString() ?? null,
      metadata: row.metadata,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    }))
  }

  /** The descriptors of the ready attachments with these ids. */
  async function readAttachmentDescriptors(tx: Transaction, attachmentIds: string[]) {
    const uniqueIds = [...new Set(attachmentIds)]
    const rows: Array<Pick<typeof attachments.$inferSelect, 'id' | 'mimeType' | 'size' | 'thumbnail'>> = []
    for (let start = 0; start < uniqueIds.length; start += inChunkSize) {
      rows.push(...await tx
        .select({ id: attachments.id, mimeType: attachments.mimeType, size: attachments.size, thumbnail: attachments.thumbnail })
        .from(attachments)
        .where(and(inArray(attachments.id, uniqueIds.slice(start, start + inChunkSize)), eq(attachments.state, 'ready'))))
    }
    return new Map(rows.map(({ id, mimeType, size, thumbnail }) => [id, { id, mimeType, size, ...(thumbnail ? { thumbnail } : {}) }]))
  }

  /** The messages with these ids in the shape of the change feed. A deleted message has no content. */
  async function readSyncMessages(tx: Transaction, messageIds: string[]): Promise<SyncMessage[]> {
    const rows: Array<typeof schema.messages.$inferSelect> = []
    for (let start = 0; start < messageIds.length; start += inChunkSize)
      rows.push(...await tx.select().from(schema.messages).where(inArray(schema.messages.id, messageIds.slice(start, start + inChunkSize))))

    const attachmentsById = await readAttachmentDescriptors(tx, [...new Set(rows.flatMap(row => row.deletedAt ? [] : row.mediaIds))])
    return rows
      .sort((left, right) => left.chatId.localeCompare(right.chatId) || (left.seq ?? 0) - (right.seq ?? 0))
      .map(row => ({
        id: row.id,
        chatId: row.chatId,
        senderId: row.senderId,
        role: row.role as MessageRole,
        content: row.deletedAt ? '' : row.content,
        attachments: row.deletedAt ? [] : row.mediaIds.flatMap(id => attachmentsById.get(id) ?? []),
        replyToMessageId: row.deletedAt ? null : row.replyToMessageId,
        extra: row.deletedAt ? null : row.extra,
        seq: row.seq ?? 0,
        createdAt: row.createdAt.getTime(),
        updatedAt: row.updatedAt.getTime(),
        deletedAt: row.deletedAt?.getTime() ?? null,
      }))
  }

  /**
   * Records the changes of one write for each user member of the changed chats, and builds the event for each of them.
   * Call it as the last step of the write transaction, so the events hold what the transaction stored.
   */
  async function recordChatChanges(tx: Transaction, changes: ChatWriteChange[], accountOnly: AccountOnlyChanges[] = []): Promise<ChatSyncPush[]> {
    const effective = changes.filter(change => change.chatChanged || change.messageIds.length > 0)
    if (effective.length === 0 && accountOnly.length === 0)
      return []

    const members = await tx
      .select({ chatId: schema.chatMembers.chatId, userId: schema.chatMembers.userId })
      .from(schema.chatMembers)
      .where(and(inArray(schema.chatMembers.chatId, effective.map(change => change.chatId)), eq(schema.chatMembers.memberType, 'user')))
    const userIdsByChatId = new Map<string, string[]>()
    for (const member of members) {
      if (member.userId)
        userIdsByChatId.set(member.chatId, [...userIdsByChatId.get(member.chatId) ?? [], member.userId])
    }

    const changesByUserId = new Map<string, ChatWriteChange[]>()
    let changeRows = 0
    for (const change of effective) {
      for (const userId of userIdsByChatId.get(change.chatId) ?? []) {
        changesByUserId.set(userId, [...changesByUserId.get(userId) ?? [], change])
        changeRows += change.messageIds.length + (change.chatChanged ? 1 : 0)
      }
    }
    // The error rolls back the write, so a request cannot multiply its rows over the members of a chat.
    const maxChangeRows = options?.maxChangeRowsPerWrite ? await options.maxChangeRowsPerWrite() : Number.POSITIVE_INFINITY
    if (changeRows > maxChangeRows)
      throw createPayloadTooLargeError(`A write records at most ${maxChangeRows} changes over all members`, 'SYNC_FANOUT_LIMIT', { changeRows })

    const chats = await readSyncChats(tx, effective.filter(change => change.chatChanged).map(change => change.chatId))
    const messages = await readSyncMessages(tx, effective.flatMap(change => change.messageIds))

    const accountOnlyByUserId = new Map(accountOnly.map(item => [item.userId, item]))
    const pushes: ChatSyncPush[] = []
    // One order of the account locks for each write, so two writes with the same users cannot wait for each other.
    // The accounts with changes of their own are in the same order.
    for (const userId of [...new Set([...changesByUserId.keys(), ...accountOnlyByUserId.keys()])].sort()) {
      const own = changesByUserId.get(userId) ?? []
      const only = accountOnlyByUserId.get(userId)
      const chatIds = new Set(own.filter(change => change.chatChanged).map(change => change.chatId))
      const messageIds = new Set(own.flatMap(change => change.messageIds))
      const ownChanges: AccountChange[] = [
        ...own.filter(change => change.chatChanged).map(change => ({ category: 'chat' as const, entityId: change.chatId })),
        ...own.flatMap(change => change.messageIds.map(id => ({ category: 'message' as const, entityId: id, parentId: change.chatId }))),
      ]
      const recorded = await recordChanges(tx, userId, [...ownChanges, ...only?.changes ?? []])
      const changeSet: SyncChangeSet = {
        chats: [...chats.filter(chat => chatIds.has(chat.id)), ...only?.chats ?? []],
        messages: messages.filter(message => messageIds.has(message.id)),
      }
      pushes.push({ userId, event: { ...recorded, changes: changeSet }, ...(only?.withoutContent ? { withoutContent: true } : {}) })
    }
    return pushes
  }

  /**
   * Gives a change row to each chat and message of the account from before the change feed.
   * The first feed read of an account calls it. It runs one time for each account.
   */
  async function backfillAccountChanges(tx: Transaction, userId: string) {
    // Writes of a chat lock its member rows before the account cursors, for example `removeMember`. The backfill
    // updates member rows of this account, so it locks them first as well. The other order can deadlock.
    await tx
      .select({ id: schema.chatMembers.id })
      .from(schema.chatMembers)
      .where(and(eq(schema.chatMembers.memberType, 'user'), eq(schema.chatMembers.userId, userId)))
      .orderBy(asc(schema.chatMembers.id))
      .for('update')
    const { backfilledAt } = await lockAccountCursor(tx, userId)
    if (backfilledAt)
      return

    const chatRows = await tx
      .select({ id: schema.chats.id })
      .from(schema.chatMembers)
      .innerJoin(schema.chats, eq(schema.chatMembers.chatId, schema.chats.id))
      .where(and(eq(schema.chatMembers.memberType, 'user'), eq(schema.chatMembers.userId, userId)))
      .orderBy(asc(schema.chats.updatedAt), asc(schema.chats.id))
    const chatIds = chatRows.map(row => row.id)
    const messageRows = chatIds.length > 0
      ? await tx
          .select({ id: schema.messages.id, chatId: schema.messages.chatId })
          .from(schema.messages)
          .where(inArray(schema.messages.chatId, chatIds))
          .orderBy(asc(schema.messages.chatId), asc(schema.messages.seq))
      : []

    // A write after the deployment of the feed already recorded its items. A second row would send them again.
    const recorded = await tx
      .select({ category: accountChanges.category, entityId: accountChanges.entityId })
      .from(accountChanges)
      .where(eq(accountChanges.ownerId, userId))
    const recordedChatIds = new Set(recorded.filter(row => row.category === 'chat').map(row => row.entityId))
    const recordedMessageIds = new Set(recorded.filter(row => row.category === 'message').map(row => row.entityId))

    await recordChanges(tx, userId, [
      ...chatIds.filter(id => !recordedChatIds.has(id)).map(id => ({ category: 'chat' as const, entityId: id })),
      ...messageRows.filter(row => !recordedMessageIds.has(row.id)).map(row => ({ category: 'message' as const, entityId: row.id, parentId: row.chatId })),
    ])
    // All existing chats and messages were backfilled above, so clear any per-chat lazy backfill markers.
    await tx.update(schema.chatMembers)
      .set({ backfillAfterSeq: null, backfillUpToSeq: null })
      .where(and(eq(schema.chatMembers.memberType, 'user'), eq(schema.chatMembers.userId, userId), isNotNull(schema.chatMembers.backfillUpToSeq)))
    await tx.update(accountSyncCursors).set({ backfilledAt: new Date() }).where(eq(accountSyncCursors.ownerId, userId))
  }

  /**
   * Lazily materializes at most `maxRows` historical messages of a newly joined chat into `account_changes` for `userId`.
   * Returns whether additional historical messages remain pending for this account.
   */
  async function backfillJoinedChatMessages(tx: Transaction, userId: string, maxRows: number): Promise<boolean> {
    if (maxRows <= 0)
      return false
    const [pending] = await tx
      .select({
        id: schema.chatMembers.id,
        chatId: schema.chatMembers.chatId,
        backfillAfterSeq: schema.chatMembers.backfillAfterSeq,
        backfillUpToSeq: schema.chatMembers.backfillUpToSeq,
      })
      .from(schema.chatMembers)
      .where(and(
        eq(schema.chatMembers.memberType, 'user'),
        eq(schema.chatMembers.userId, userId),
        isNotNull(schema.chatMembers.backfillUpToSeq),
      ))
      .orderBy(asc(schema.chatMembers.chatId), asc(schema.chatMembers.id))
      .limit(1)
      .for('update')

    if (!pending || pending.backfillUpToSeq === null)
      return false

    const rows = await tx
      .select({ id: schema.messages.id, seq: schema.messages.seq })
      .from(schema.messages)
      .where(and(
        eq(schema.messages.chatId, pending.chatId),
        gt(schema.messages.seq, pending.backfillAfterSeq ?? 0),
        lte(schema.messages.seq, pending.backfillUpToSeq),
      ))
      .orderBy(asc(schema.messages.seq))
      .limit(maxRows + 1)

    const batch = rows.slice(0, maxRows)
    const moreInChat = rows.length > maxRows
    if (batch.length > 0) {
      await recordChanges(
        tx,
        userId,
        batch.map(row => ({ category: 'message' as const, entityId: row.id, parentId: pending.chatId })),
      )
    }

    if (moreInChat) {
      await tx.update(schema.chatMembers)
        .set({ backfillAfterSeq: batch[batch.length - 1].seq ?? pending.backfillUpToSeq })
        .where(eq(schema.chatMembers.id, pending.id))
      return true
    }

    await tx.update(schema.chatMembers)
      .set({ backfillAfterSeq: null, backfillUpToSeq: null })
      .where(eq(schema.chatMembers.id, pending.id))

    const [nextPending] = await tx
      .select({ id: schema.chatMembers.id })
      .from(schema.chatMembers)
      .where(and(
        eq(schema.chatMembers.memberType, 'user'),
        eq(schema.chatMembers.userId, userId),
        isNotNull(schema.chatMembers.backfillUpToSeq),
      ))
      .limit(1)
    return Boolean(nextPending)
  }

  // ---- public API ---------------------------------------------------------

  return {
    // -- Chat management (REST) ---------------------------------------------

    async createChat(userId: string, payload: CreateChatPayload) {
      return db.transaction(async (tx) => {
        const chatId = payload.id ?? nanoid()
        const now = new Date()

        await tx.insert(schema.chats).values({
          id: chatId,
          type: payload.type ?? 'group',
          title: payload.title ?? null,
          createdAt: now,
          updatedAt: now,
        })

        // Always add creator as a user member
        await tx.insert(schema.chatMembers).values({
          chatId,
          memberType: 'user',
          userId,
          characterId: null,
        })

        // Add additional members if provided
        if (payload.members && payload.members.length > 0) {
          // Each user member gets a change row for each write of the chat. Only existing accounts, each once, can be
          // members, so a request cannot multiply its writes over made-up ids.
          const otherUserIds = new Set<string>()
          for (const member of payload.members) {
            if (member.type !== 'user')
              continue
            if (!member.userId)
              throw createBadRequestError('A user member needs a userId', 'CHAT_MEMBER_INVALID')
            if (member.userId !== userId)
              otherUserIds.add(member.userId)
          }
          if (otherUserIds.size > 0) {
            const found = await tx
              .select({ id: authUsers.id })
              .from(authUsers)
              .where(inArray(authUsers.id, [...otherUserIds]))
            if (found.length !== otherUserIds.size)
              throw createNotFoundError('User not found')
          }

          const seenUserIds = new Set<string>([userId])
          const extra = payload.members
            .filter((m) => {
              if (m.type !== 'user' || !m.userId)
                return true
              // Skip the creator and repeated users.
              if (seenUserIds.has(m.userId))
                return false
              seenUserIds.add(m.userId)
              return true
            })
            .map(m => ({
              chatId,
              memberType: m.type,
              userId: m.type === 'user' ? (m.userId ?? null) : null,
              characterId: m.type !== 'user' ? (m.characterId ?? null) : null,
            }))

          if (extra.length > 0) {
            await tx.insert(schema.chatMembers).values(extra)
          }
        }

        const pushes = await recordChatChanges(tx, [{ chatId, chatChanged: true, messageIds: [] }])
        return { chat: { id: chatId, type: payload.type ?? 'group', title: payload.title ?? null, createdAt: now, updatedAt: now }, pushes }
      }).then(({ chat, pushes }) => {
        emitOutcome({ pushes, newMessages: [] })
        return chat
      })
    },

    /** Calls `listener` after each committed write with what the socket layer must send. Returns the function that stops it. */
    onSyncOutcome(listener: (outcome: ChatSyncOutcome) => void) {
      outcomeListeners.add(listener)
      return () => {
        outcomeListeners.delete(listener)
      }
    },

    readSyncChats,
    readSyncMessages,
    backfillAccountChanges,

    /**
     * Deletes the chats of the owner whose character member is `cardId`, inside the transaction of a card deletion,
     * and marks them with the card. A chat that is already deleted keeps its own deletion and gets no mark.
     *
     * @returns The events to send after the commit, with {@link ChatService.publishPushes}.
     */
    async deleteChatsOfCharacter(tx: Transaction, ownerId: string, cardId: string): Promise<ChatSyncPush[]> {
      const chatIds = await chatsOfCharacter(tx, ownerId, cardId, { deleted: false })
      if (chatIds.length === 0)
        return []
      const now = new Date()
      await tx.update(schema.chats)
        .set({ deletedAt: now, updatedAt: now, deletedWithCardId: cardId })
        .where(inArray(schema.chats.id, chatIds))
      return recordChatChanges(tx, chatIds.map(chatId => ({ chatId, chatChanged: true, messageIds: [] })))
    },

    /** Restores the chats that the deletion of `cardId` deleted, inside the transaction of the card restore. */
    async restoreChatsOfCharacter(tx: Transaction, ownerId: string, cardId: string): Promise<ChatSyncPush[]> {
      const chatIds = await chatsOfCharacter(tx, ownerId, cardId, { deleted: true })
      if (chatIds.length === 0)
        return []
      await tx.update(schema.chats)
        .set({ deletedAt: null, deletedWithCardId: null, updatedAt: new Date() })
        .where(inArray(schema.chats.id, chatIds))
      return recordChatChanges(tx, chatIds.map(chatId => ({ chatId, chatChanged: true, messageIds: [] })))
    },

    /**
     * Locks the chats of a character before a card deletion or restore records its changes. The account cursor is
     * locked last in each write, so the chats must be locked before it.
     */
    async lockChatsOfCharacter(tx: Transaction, ownerId: string, cardId: string) {
      await chatsOfCharacter(tx, ownerId, cardId, { deleted: false })
      await chatsOfCharacter(tx, ownerId, cardId, { deleted: true })
    },

    /** Sends the events of a committed write that another service ran. */
    publishPushes(pushes: ChatSyncPush[]) {
      emitOutcome({ pushes, newMessages: [] })
    },
    backfillJoinedChatMessages,

    /**
     * Applies many chat writes in one transaction: create, rename, pin, archive, delete, and add, edit, or delete messages.
     * Resolves to the id and the highest `seq` of each chat, in the order of the input, and to the account cursor.
     *
     * Each item is compared with the stored item by its id. An equal item is not written again, so a retry of a
     * stored request writes nothing, and a large chat can arrive in several requests.
     *
     * - A new message takes the next `seq` of its chat and the time of the request. An edit and a deletion keep the `seq`.
     * - The time of a chat moves only to a later `updatedAt` of the request. An upload of old messages does not move it.
     * - A time after the server time becomes the server time.
     *
     * See `server/docs/ai/adr/2026-12-06-account-change-feed.md`.
     */
    async batchWriteChats(userId: string, chats: BatchWriteChatsRequest['chats']) {
      const written = await db.transaction(async (tx) => {
        await verifyAttachments(tx, userId, chats.flatMap(chat => chat.deleted ? [] : chat.messages.flatMap(message => 'deleted' in message ? [] : message.mediaIds ?? [])))

        const now = new Date()
        // A time after the server time would keep an item above every later item.
        const timeOf = (value: string | undefined) => value ? min([parseISO(value), now]) : now
        const sameTime = (left: Date | null, right: Date | null) => left === null || right === null ? left === right : isSameTime(left, right)
        const maxSeqByChatId = new Map<string, number>()
        const changes: ChatWriteChange[] = []
        const inserted: Array<{ chatId: string, fromSeq: number, toSeq: number, messageIds: string[] }> = []
        let newCount = 0

        // Two requests with the same chats in another order would each hold a chat row that the other waits for.
        // One order of the row locks for each request prevents that.
        for (const chat of [...chats].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)) {
          const change: ChatWriteChange = { chatId: chat.id, chatChanged: false, messageIds: [] }
          changes.push(change)

          // A retry can run while the first request has not committed. A row lock holds no missing row, so the
          // insert itself decides which request creates the chat. The other one waits and then reads the stored chat.
          let created = false
          if (!chat.deleted) {
            const createdAt = timeOf(chat.createdAt)
            const inserted = await tx.insert(schema.chats).values({
              id: chat.id,
              type: 'bot',
              title: chat.title ?? null,
              pinnedAt: chat.pinnedAt ? timeOf(chat.pinnedAt) : null,
              archivedAt: chat.archivedAt ? timeOf(chat.archivedAt) : null,
              metadata: chat.metadata ?? null,
              createdAt,
              updatedAt: chat.updatedAt ? timeOf(chat.updatedAt) : createdAt,
            }).onConflictDoNothing().returning({ id: schema.chats.id })
            created = inserted.length > 0
          }
          const [stored] = created ? [] : await tx.select().from(schema.chats).where(eq(schema.chats.id, chat.id)).for('update')

          if (chat.deleted) {
            if (stored && !stored.deletedAt) {
              await verifyMembership(tx, chat.id, userId)
              await tx.update(schema.chats).set({ deletedAt: now, updatedAt: now }).where(eq(schema.chats.id, chat.id))
              change.chatChanged = true
            }
            maxSeqByChatId.set(chat.id, 0)
            continue
          }

          if (stored?.deletedAt)
            throw createConflictError('Chat is deleted')
          if (stored) {
            await verifyMembership(tx, chat.id, userId)

            const updates: Partial<typeof schema.chats.$inferInsert> = {}
            if (chat.title !== undefined && chat.title !== stored.title)
              updates.title = chat.title
            if (chat.pinnedAt !== undefined) {
              const pinnedAt = chat.pinnedAt === null ? null : timeOf(chat.pinnedAt)
              if (!sameTime(pinnedAt, stored.pinnedAt))
                updates.pinnedAt = pinnedAt
            }
            if (chat.archivedAt !== undefined) {
              const archivedAt = chat.archivedAt === null ? null : timeOf(chat.archivedAt)
              if (!sameTime(archivedAt, stored.archivedAt))
                updates.archivedAt = archivedAt
            }
            if (chat.metadata !== undefined && !isEqual(chat.metadata, stored.metadata))
              updates.metadata = chat.metadata
            if (chat.updatedAt !== undefined && isAfter(timeOf(chat.updatedAt), stored.updatedAt))
              updates.updatedAt = timeOf(chat.updatedAt)

            if (Object.keys(updates).length > 0) {
              await tx.update(schema.chats).set(updates).where(eq(schema.chats.id, chat.id))
              change.chatChanged = true
            }
          }
          else {
            await tx.insert(schema.chatMembers).values([
              { chatId: chat.id, memberType: 'user' as const, userId, characterId: null },
              ...(chat.characterId ? [{ chatId: chat.id, memberType: 'character' as const, userId: null, characterId: chat.characterId }] : []),
            ])
            change.chatChanged = true
          }

          const [{ maxSeq }] = await tx
            .select({ maxSeq: sql<number>`coalesce(max(${schema.messages.seq}), 0)` })
            .from(schema.messages)
            .where(eq(schema.messages.chatId, chat.id))

          const messageIds = chat.messages.map(message => message.id)
          const storedMessages = messageIds.length > 0
            ? await tx.select().from(schema.messages).where(inArray(schema.messages.id, messageIds))
            : []
          if (storedMessages.some(message => message.chatId !== chat.id))
            throw createConflictError('Message already belongs to another chat')
          const storedById = new Map(storedMessages.map(message => [message.id, message]))

          let seq = Number(maxSeq)
          const fromSeq = seq + 1
          const values: Array<typeof schema.messages.$inferInsert> = []
          const seen = new Set<string>()
          for (const message of chat.messages) {
            // A request that names a message twice applies the first entry.
            if (seen.has(message.id))
              continue
            seen.add(message.id)

            const storedMessage = storedById.get(message.id)
            // A deleted message stays deleted, and the deletion of a message that never arrived has nothing to remove.
            if (storedMessage?.deletedAt || ('deleted' in message && !storedMessage))
              continue

            if (storedMessage) {
              const next = 'deleted' in message
                ? undefined
                : { content: message.content, mediaIds: message.mediaIds ?? [], replyToMessageId: message.replyToMessageId ?? null, extra: message.extra ?? null }
              if (next
                && storedMessage.content === next.content
                && isEqual(storedMessage.mediaIds, next.mediaIds)
                && storedMessage.replyToMessageId === next.replyToMessageId
                && isEqual(storedMessage.extra, next.extra)) {
                continue
              }

              // A row from before message ownership has no sender, and cannot be attributed to a user.
              if (storedMessage.senderId !== resolveSenderId(storedMessage.role, userId))
                throw createForbiddenError()
              await tx.update(schema.messages)
                .set(next ? { ...next, updatedAt: now } : { deletedAt: now, updatedAt: now })
                .where(eq(schema.messages.id, message.id))
              change.messageIds.push(message.id)
              continue
            }

            // A deletion of a message that never arrived left the loop above.
            if ('deleted' in message)
              continue
            const createdAt = timeOf(message.createdAt)
            values.push({
              id: message.id,
              chatId: chat.id,
              senderId: resolveSenderId(message.role, userId),
              role: message.role,
              seq: ++seq,
              content: message.content,
              replyToMessageId: message.replyToMessageId ?? null,
              mediaIds: message.mediaIds ?? [],
              stickerIds: [],
              extra: message.extra ?? null,
              createdAt,
              updatedAt: createdAt,
            })
          }

          // Postgres takes at most 65535 parameters for one statement.
          for (let start = 0; start < values.length; start += 2000)
            await tx.insert(schema.messages).values(values.slice(start, start + 2000))
          if (values.length > 0) {
            change.messageIds.push(...values.map(value => value.id!))
            inserted.push({ chatId: chat.id, fromSeq, toSeq: seq, messageIds: values.map(value => value.id!) })
            newCount += values.length
          }

          maxSeqByChatId.set(chat.id, seq)
        }

        const pushes = await recordChatChanges(tx, changes)
        const { cursor } = await lockAccountCursor(tx, userId)
        const records = chats.map(chat => ({ id: chat.id, maxSeq: maxSeqByChatId.get(chat.id) ?? 0 }))
        return { records, cursor, pushes, inserted, newCount }
      })

      if (written.newCount > 0)
        metrics?.chatMessages.add(written.newCount)

      // NOTICE:
      // Clients from before the change feed listen for `chat:new-messages` and do not read `sync:changes`.
      // They need the new messages of a REST write in the old payload.
      // Source: server/docs/ai/adr/2026-12-06-account-change-feed.md, section 6.
      // Removal condition: the removal of `chat:send-messages`, `chat:pull-messages`, and `chat:new-messages`.
      const ownPush = written.pushes.find(push => push.userId === userId)
      const pushedMessages = ownPush?.event.changes.messages ?? []
      const newMessages = written.inserted.map(({ chatId, fromSeq, toSeq, messageIds }) => {
        const ids = new Set(messageIds)
        return {
          userIds: written.pushes.filter(push => push.event.changes.messages.some(message => message.chatId === chatId)).map(push => push.userId),
          payload: { chatId, fromSeq, toSeq, messages: pushedMessages.filter(message => ids.has(message.id)) },
        }
      })
      emitOutcome({ pushes: written.pushes, newMessages })

      return { records: written.records, cursor: written.cursor }
    },

    async getChat(userId: string, chatId: string) {
      return db.transaction(async (tx) => {
        const chat = await verifyMembership(tx, chatId, userId)
        const members = await tx.query.chatMembers.findMany({
          where: eq(schema.chatMembers.chatId, chatId),
        })
        return { ...chat, members }
      })
    },

    async listChats(userId: string) {
      const rows = await db
        .select({ chat: schema.chats })
        .from(schema.chatMembers)
        .innerJoin(schema.chats, eq(schema.chatMembers.chatId, schema.chats.id))
        .where(and(
          eq(schema.chatMembers.memberType, 'user'),
          eq(schema.chatMembers.userId, userId),
          isNull(schema.chats.deletedAt),
        ))

      if (rows.length === 0)
        return []

      // A second device reads the character of each chat from its members.
      const members = await db
        .select()
        .from(schema.chatMembers)
        .where(inArray(schema.chatMembers.chatId, rows.map(r => r.chat.id)))
      const membersByChatId = groupBy(members, member => member.chatId)

      return rows.map(r => ({ ...r.chat, members: membersByChatId[r.chat.id] }))
    },

    async updateChat(userId: string, chatId: string, updates: { title?: string }) {
      return db.transaction(async (tx) => {
        await verifyMembership(tx, chatId, userId)
        const now = new Date()

        const [updated] = await tx.update(schema.chats)
          .set({ ...updates, updatedAt: now })
          .where(eq(schema.chats.id, chatId))
          .returning()

        return { result: updated, pushes: await recordChatChanges(tx, [{ chatId, chatChanged: true, messageIds: [] }]) }
      }).then(publishAndReturn)
    },

    async deleteChat(userId: string, chatId: string) {
      return db.transaction(async (tx) => {
        await verifyMembership(tx, chatId, userId)
        const now = new Date()

        const [deleted] = await tx.update(schema.chats)
          .set({ deletedAt: now, updatedAt: now })
          .where(eq(schema.chats.id, chatId))
          .returning()

        return { result: deleted, pushes: await recordChatChanges(tx, [{ chatId, chatChanged: true, messageIds: [] }]) }
      }).then(publishAndReturn)
    },

    async addMember(userId: string, chatId: string, member: { type: ChatMemberType, userId?: string, characterId?: string }) {
      // TODO: Push these invariants up into the HTTP schema and convert failures to API errors instead of generic Error.
      // Validate that user-type members have a userId and non-user members have a characterId
      if (member.type === 'user' && !member.userId) {
        throw new Error('userId is required for user-type members')
      }
      if (member.type !== 'user' && !member.characterId) {
        throw new Error('characterId is required for non-user-type members')
      }

      return db.transaction(async (tx) => {
        await verifyMembership(tx, chatId, userId)

        // The chat row lock makes two additions count the members one after the other.
        await tx.select({ id: schema.chats.id }).from(schema.chats).where(eq(schema.chats.id, chatId)).for('update')

        if (member.type === 'user' && member.userId) {
          const [targetUser] = await tx
            .select({ id: authUsers.id })
            .from(authUsers)
            .where(eq(authUsers.id, member.userId))
            .limit(1)
          if (!targetUser)
            throw createNotFoundError('User not found')

          const [existing] = await tx
            .select()
            .from(schema.chatMembers)
            .where(and(
              eq(schema.chatMembers.chatId, chatId),
              eq(schema.chatMembers.memberType, 'user'),
              eq(schema.chatMembers.userId, member.userId),
            ))
            .limit(1)
          if (existing)
            return { result: existing, pushes: [] }
        }

        const [{ memberCount }] = await tx
          .select({ memberCount: sql<number>`count(*)` })
          .from(schema.chatMembers)
          .where(eq(schema.chatMembers.chatId, chatId))
        if (Number(memberCount) >= MAX_CHAT_MEMBERS)
          throw createBadRequestError(`A chat has at most ${MAX_CHAT_MEMBERS} members`, 'CHAT_MEMBER_LIMIT')

        // Bound write amplification: record only the highest existing seq on the membership row so the new member's
        // devices lazily page historical messages through `sync-feed` instead of materializing all rows on add.
        let maxSeq = 0
        if (member.type === 'user' && member.userId) {
          const [{ highest }] = await tx
            .select({ highest: sql<number>`coalesce(max(${schema.messages.seq}), 0)` })
            .from(schema.messages)
            .where(eq(schema.messages.chatId, chatId))
          maxSeq = Number(highest)
        }

        const [added] = await tx.insert(schema.chatMembers).values({
          chatId,
          memberType: member.type,
          userId: member.type === 'user' ? (member.userId ?? null) : null,
          characterId: member.type !== 'user' ? (member.characterId ?? null) : null,
          backfillAfterSeq: maxSeq > 0 ? 0 : null,
          backfillUpToSeq: maxSeq > 0 ? maxSeq : null,
        }).returning()

        // The event of the new member carries no content when history awaits lazy backfill, so its devices poll the feed.
        const accountOnly: AccountOnlyChanges[] = member.type === 'user' && member.userId && maxSeq > 0
          ? [{ userId: member.userId, changes: [], withoutContent: true }]
          : []

        return { result: added, pushes: await recordChatChanges(tx, [{ chatId, chatChanged: true, messageIds: [] }], accountOnly) }
      }).then(publishAndReturn)
    },

    async getMembers(chatId: string) {
      return db.query.chatMembers.findMany({
        where: eq(schema.chatMembers.chatId, chatId),
      })
    },

    async removeMember(userId: string, chatId: string, memberId: string) {
      return db.transaction(async (tx) => {
        await verifyMembership(tx, chatId, userId)

        // Lock the chat row before removing the member so a concurrent write cannot read stale membership
        // and push a live snapshot to the removed account after its revocation.
        await tx.select({ id: schema.chats.id }).from(schema.chats).where(eq(schema.chats.id, chatId)).for('update')

        const [removed] = await tx.delete(schema.chatMembers)
          .where(and(
            eq(schema.chatMembers.id, memberId),
            eq(schema.chatMembers.chatId, chatId),
          ))
          .returning()

        if (!removed)
          throw createNotFoundError('Member not found')
        // The removed user is no member now, so the changes of the chat do not reach that account. Its devices learn of
        // the removal as a deletion of the chat, without the content of the chat.
        const accountOnly: AccountOnlyChanges[] = removed.memberType === 'user' && removed.userId
          ? [{ userId: removed.userId, changes: [{ category: 'chat', entityId: chatId }], chats: [revokedSyncChat(chatId, new Date())] }]
          : []
        return { result: removed, pushes: await recordChatChanges(tx, [{ chatId, chatChanged: true, messageIds: [] }], accountOnly) }
      }).then(publishAndReturn)
    },

    // -- Message sync (WS) --------------------------------------------------

    async pushMessages(userId: string, chatId: string, messages: PushMessage[]) {
      if (messages.some(message => message.role !== 'user' && message.role !== 'assistant'))
        throw createBadRequestError('Only user and assistant messages can be synchronized')

      const result = await db.transaction(async (tx) => {
        await verifyMembership(tx, chatId, userId)

        // Lock chat row to serialize seq assignment
        const [chatRow] = await tx
          .select({ id: schema.chats.id })
          .from(schema.chats)
          .where(eq(schema.chats.id, chatId))
          .for('update')

        if (!chatRow)
          throw createNotFoundError('Chat not found')

        await verifyAttachments(tx, userId, messages.flatMap(message => message.mediaIds ?? []))

        // Get current max seq for this chat
        const [{ maxSeq }] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${schema.messages.seq}), 0)` })
          .from(schema.messages)
          .where(eq(schema.messages.chatId, chatId))

        const now = new Date()

        // Split into new vs existing messages
        const messageIds = messages.map(m => m.id)
        const existingMessages = messageIds.length > 0
          ? await tx.select({
              id: schema.messages.id,
              chatId: schema.messages.chatId,
              senderId: schema.messages.senderId,
              role: schema.messages.role,
              content: schema.messages.content,
              mediaIds: schema.messages.mediaIds,
            }).from(schema.messages).where(inArray(schema.messages.id, messageIds))
          : []

        if (existingMessages.some(message => message.chatId !== chatId))
          throw createConflictError('Message already belongs to another chat')

        const existingMessagesById = new Map(existingMessages.map(message => [message.id, message]))
        const unchangedLegacyAssistantIds = new Set<string>()
        if (messages.some((message) => {
          const existingMessage = existingMessagesById.get(message.id)
          if (existingMessage == null)
            return false

          if (existingMessage.senderId === resolveSenderId(message.role, userId))
            return false

          // A pre-ownership assistant row cannot be safely attributed to a user.
          // An exact retry is nevertheless safe to acknowledge because it does
          // not mutate the stored message or its sequence.
          if (
            existingMessage.senderId == null
            && existingMessage.role === 'assistant'
            && message.role === 'assistant'
            && existingMessage.content === message.content
            && isEqual(existingMessage.mediaIds, message.mediaIds ?? [])
          ) {
            unchangedLegacyAssistantIds.add(message.id)
            return false
          }

          return true
        })) {
          throw createForbiddenError()
        }

        const existingIds = new Set(existingMessages.map(m => m.id))

        const newMsgs = messages.filter(m => !existingIds.has(m.id))
        const updateMsgs = messages.filter(m => existingIds.has(m.id) && !unchangedLegacyAssistantIds.has(m.id))

        let currentSeq = maxSeq

        // Insert new messages with seq
        if (newMsgs.length > 0) {
          const values = newMsgs.map((m) => {
            currentSeq++
            return {
              id: m.id,
              chatId,
              senderId: resolveSenderId(m.role, userId),
              role: m.role,
              seq: currentSeq,
              content: m.content,
              replyToMessageId: m.replyToMessageId ?? null,
              mediaIds: m.mediaIds ?? [],
              stickerIds: [] as string[],
              createdAt: now,
              updatedAt: now,
            }
          })
          await tx.insert(schema.messages).values(values)
        }

        // NOTICE:
        // An edit through `chat:send-messages` gives the message a new `seq`. A client from before the change feed
        // finds an edit only by `chat:pull-messages`. `batchWriteChats` keeps the `seq`.
        // Source: server/docs/ai/adr/2026-12-06-account-change-feed.md, sections 3a and 6.
        // Removal condition: the removal of `chat:send-messages` and `chat:pull-messages`.
        for (const m of updateMsgs) {
          currentSeq++
          await tx.update(schema.messages)
            .set({ content: m.content, mediaIds: m.mediaIds ?? [], replyToMessageId: m.replyToMessageId ?? null, seq: currentSeq, updatedAt: now })
            .where(and(eq(schema.messages.id, m.id), eq(schema.messages.chatId, chatId)))
        }

        // Update chat updatedAt
        await tx.update(schema.chats)
          .set({ updatedAt: now })
          .where(eq(schema.chats.id, chatId))

        const pushes = await recordChatChanges(tx, [{
          chatId,
          chatChanged: true,
          messageIds: [...newMsgs, ...updateMsgs].map(message => message.id),
        }])

        return {
          seq: currentSeq,
          fromSeq: maxSeq + 1,
          toSeq: currentSeq,
          newCount: newMsgs.length,
          totalCount: messages.length,
          pushes,
        }
      })

      // `chat:send-messages` sends its own `chat:new-messages` payload, so only the feed events go out here.
      emitOutcome({ pushes: result.pushes, newMessages: [] })

      if (result.totalCount > 0) {
        metrics?.chatMessages.add(result.totalCount)
      }
      metrics?.wsMessagesReceived.add(result.totalCount)

      return { seq: result.seq, fromSeq: result.fromSeq, toSeq: result.toSeq }
    },

    /**
     * Soft-delete the user's footprint in chats. Per-chat strategy depends
     * on `chat.type`:
     *
     * - `private` / `bot` (1-on-1, user IS the chat): soft-delete the chat
     *   row + the user's messages. Nothing else can read those messages
     *   (chat is gone), so soft-deleting them is just keeping audit consistent.
     *
     * - `group` / `channel` (shared): drop only this user's `chat_members`
     *   row; the chat + other members survive. The user's messages are
     *   **kept intact** — deleting them would corrupt the conversation
     *   context for remaining members ("B replied to nothing"). Sender
     *   anonymization is automatic: `messages.senderId` is bare text with
     *   no FK, so after better-auth hard-deletes the user row, the senderId
     *   string still groups the user's messages together but cannot be
     *   joined to any PII (name / email are gone with the user row). The
     *   UI is expected to render `senderId` whose user lookup misses as
     *   "Deleted User".
     *
     * `chat_members` rows for shared chats are **hard-deleted** because the
     * table was designed without a `deletedAt` column; auditing who was in
     * which chat is preserved through `messages.senderId` for the messages
     * the user actually authored.
     *
     * Idempotent: `WHERE deletedAt IS NULL` skips already-stamped rows on
     * retry; re-deleting an already-removed `chat_members` row is a no-op.
     */
    async deleteAllForUser(userId: string) {
      const now = new Date()

      // Join chat_members → chats so we can branch by chat.type without a
      // second round-trip per row.
      const memberChats = await db
        .select({ chatId: schema.chatMembers.chatId, chatType: schema.chats.type })
        .from(schema.chatMembers)
        .innerJoin(schema.chats, eq(schema.chatMembers.chatId, schema.chats.id))
        .where(eq(schema.chatMembers.userId, userId))

      const soloChatIds = memberChats
        .filter(r => r.chatType === 'private' || r.chatType === 'bot')
        .map(r => r.chatId)
      const sharedChatIds = memberChats
        .filter(r => r.chatType === 'group' || r.chatType === 'channel')
        .map(r => r.chatId)

      let soloChatCount = 0
      let droppedMemberships = 0
      let soloMessageCount = 0
      let preservedSharedMessages = 0

      if (soloChatIds.length > 0) {
        const updatedChats = await db.update(schema.chats)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(
            inArray(schema.chats.id, soloChatIds),
            isNull(schema.chats.deletedAt),
          ))
          .returning({ id: schema.chats.id })
        soloChatCount = updatedChats.length

        // Soft-delete user-authored messages in solo chats only. The chat
        // itself is gone, so this is purely audit/consistency hygiene.
        const updatedMessages = await db.update(schema.messages)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(
            inArray(schema.messages.chatId, soloChatIds),
            eq(schema.messages.senderId, userId),
            isNull(schema.messages.deletedAt),
          ))
          .returning({ id: schema.messages.id })
        soloMessageCount = updatedMessages.length
      }

      if (sharedChatIds.length > 0) {
        const sortedSharedChatIds = [...new Set(sharedChatIds)].sort()
        const sharedPushes = await db.transaction(async (tx) => {
          // Lock chats in stable id order before updating memberships and recording surviving-member changes.
          await tx.select({ id: schema.chats.id })
            .from(schema.chats)
            .where(inArray(schema.chats.id, sortedSharedChatIds))
            .orderBy(asc(schema.chats.id))
            .for('update')

          const dropped = await tx.delete(schema.chatMembers)
            .where(and(
              inArray(schema.chatMembers.chatId, sortedSharedChatIds),
              eq(schema.chatMembers.userId, userId),
            ))
            .returning({ id: schema.chatMembers.id, chatId: schema.chatMembers.chatId })
          droppedMemberships = dropped.length

          const affectedChatIds = [...new Set(dropped.map(row => row.chatId))]
          return affectedChatIds.length > 0
            ? recordChatChanges(tx, affectedChatIds.map(chatId => ({ chatId, chatChanged: true, messageIds: [] })))
            : []
        })
        emitOutcome({ pushes: sharedPushes, newMessages: [] })

        // Count (do not mutate) the user's messages in shared chats to make
        // the preservation visible in logs. These rows stay live so other
        // members keep their conversation context; sender anonymizes itself
        // once better-auth hard-deletes the user row.
        const kept = await db.select({ id: schema.messages.id })
          .from(schema.messages)
          .where(and(
            inArray(schema.messages.chatId, sortedSharedChatIds),
            eq(schema.messages.senderId, userId),
            isNull(schema.messages.deletedAt),
          ))
        preservedSharedMessages = kept.length
      }

      // The change rows name the items of the account. They have no use after the deletion.
      await deleteAccountChanges(db, userId)

      logger.withFields({
        userId,
        soloChats: soloChatCount,
        sharedChatMembershipsDropped: droppedMemberships,
        soloMessages: soloMessageCount,
        preservedSharedMessages,
      }).log('Chats footprint processed for user (solo soft-deleted, shared anonymized)')
    },

    async pullMessages(userId: string, chatId: string, afterSeq: number, limit?: number) {
      return db.transaction(async (tx) => {
        await verifyMembership(tx, chatId, userId)

        const clamped = clampLimit(limit)

        const rows = await tx
          .select()
          .from(schema.messages)
          .where(and(
            eq(schema.messages.chatId, chatId),
            gt(schema.messages.seq, afterSeq),
            // This reply has no mark for a deleted message, so a client from before the change feed would show its text.
            isNull(schema.messages.deletedAt),
          ))
          .orderBy(schema.messages.seq)
          .limit(clamped)

        // Get current max seq
        const [{ maxSeq }] = await tx
          .select({ maxSeq: sql<number>`coalesce(max(${schema.messages.seq}), 0)` })
          .from(schema.messages)
          .where(eq(schema.messages.chatId, chatId))

        const attachmentIds = [...new Set(rows.flatMap(row => row.deletedAt ? [] : row.mediaIds))]
        const attachmentsById = await readAttachmentDescriptors(tx, attachmentIds)

        const wireMessages: WireMessage[] = rows.map(r => ({
          id: r.id,
          chatId: r.chatId,
          senderId: r.senderId,
          role: r.role as MessageRole,
          content: r.content,
          attachments: r.deletedAt ? [] : r.mediaIds.flatMap(id => attachmentsById.get(id) ?? []),
          replyToMessageId: r.replyToMessageId,
          seq: r.seq!,
          createdAt: r.createdAt.getTime(),
          updatedAt: r.updatedAt.getTime(),
        }))

        return { messages: wireMessages, seq: maxSeq }
      })
    },
  }
}

export type ChatService = ReturnType<typeof createChatService>
