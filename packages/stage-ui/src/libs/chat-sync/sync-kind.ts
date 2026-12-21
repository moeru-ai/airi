import type { BatchWriteChatsResponse, SyncChangeSet, SyncChat, SyncMessage } from '@proj-airi/server-sdk-shared/v2'

import type { ChatSyncState } from '../../database/repos/account-sync.repo'
import type { ChatHistoryItem } from '../../types/chat'
import type { ChatSessionMeta, ChatSessionRecord } from '../../types/chat-session'
import type { SyncKind, SyncPushResult, SyncRefusalReason, SyncRefusedItem, SyncRunContext } from '../account-sync'
import type { ChatBatchInput } from './batch-requests'
import type { ChatBatchMessage, ProjectedMessage } from './sync-projection'

import { errorMessageFrom } from '@moeru/std'
import { BatchWriteChatsResponseSchema } from '@proj-airi/server-sdk-shared/v2'
import { parse, ValiError } from 'valibot'

import { AccountSyncRequestError, readAccountResponse } from '../account-sync'
import { downloadCloudMessageAttachments, uploadCloudAttachment } from './attachments'
import { splitBatchRequests } from './batch-requests'
import { characterIdOfRemoteChat } from './cloud-mapper'
import { HttpResponseError } from './http-response'
import { hashOfRemoteChat, hashOfRemoteMessage, importOriginOf, isAccountSyncableMessage, projectChat, projectMessage, remoteMessageToLocal, stableStringify } from './sync-projection'

/** How a change of the account reaches one stored session. It runs in one task with the read and the write of the session. */
export type ChatSessionChange = (current: ChatSessionRecord | undefined) => ChatSessionRecord | undefined

/**
 * What the chat sync needs from the owner of the sessions. The session store gives it.
 *
 * The sync never keeps a session. It reads the current one before each step, so a failed run loses nothing.
 */
export interface ChatSyncHost {
  /** Aborts prepared requests when a memory erasure invalidates their chat text. */
  redactionSignal: () => AbortSignal
  /** The metadata of each session of the account on this device. */
  sessionMetas: (userId: string) => ChatSessionMeta[]
  /** The stored session with its messages. */
  readSession: (sessionId: string) => Promise<ChatSessionRecord | undefined>
  /**
   * Gives the latest session to `change` and stores the result, in one task. `change` returns nothing to leave the
   * session as it is. A session that does not exist arrives as `undefined`, and the result creates it.
   * The write is not a local change: it does not mark the session for a push and does not move its time.
   */
  updateSession: (sessionId: string, change: ChatSessionChange) => Promise<void>
  /** Removes a session that the account deleted. It leaves no deletion to send. */
  removeSession: (sessionId: string) => Promise<void>
  /** Marks a session whose local content differs from the account, so the next push sends it. */
  markChanged: (sessionId: string) => Promise<void>
  /** Clears the mark of a pushed session when the session did not change since `revision`, and records that the account has it. */
  /** Clears the mark when the session did not change during the push, and the deletion records that the push sent. */
  markPushed: (sessionId: string, revision: number | undefined, sentDeletions: readonly string[]) => Promise<void>
  /** The ids of the chats that the user deleted on this device and that the account can still hold. */
  deletedChatIds: (userId: string) => Promise<string[]>
  forgetDeletedChats: (userId: string, chatIds: string[]) => Promise<void>
  /** Whether a session stays on this device, for example a hidden task session. */
  staysLocal: (meta: ChatSessionMeta) => boolean
}

export interface ChatSyncStateStore {
  getChatState: (userId: string, chatId: string) => Promise<ChatSyncState>
  saveChatState: (userId: string, chatId: string, state: ChatSyncState) => Promise<void>
  removeChatState: (userId: string, chatId: string) => Promise<void>
  clearChatStates: (userId: string) => Promise<void>
}

export interface ChatSyncKindOptions {
  host: ChatSyncHost
  states: ChatSyncStateStore
  serverUrl: string
  /** A fetch that adds the credentials of the account. */
  fetch: typeof fetch
  /** Returns `false` while the user keeps chats on this device. A push then sends nothing, and the changes wait. */
  isEnabled: () => boolean
  /** @default 60_000 */
  requestTimeoutMs?: number
}

/** The sessions that one push step reads, so a long history does not hold every message. */
const SESSIONS_PER_STEP = 50

function refusalReasonOf(status: number): SyncRefusalReason | undefined {
  if (status === 413)
    return 'too-large'
  if (status === 400)
    return 'invalid'
  if (status === 403)
    return 'forbidden'
  if (status === 409)
    return 'conflict'
  return undefined
}

/** The time of an account message among local messages: before the first message that is later. */
function insertByTime(messages: ChatHistoryItem[], message: ChatHistoryItem) {
  const createdAt = message.createdAt ?? Number.POSITIVE_INFINITY
  const index = messages.findIndex(item => (item.createdAt ?? Number.NEGATIVE_INFINITY) > createdAt)
  if (index < 0)
    messages.push(message)
  else
    messages.splice(index, 0, message)
}

/**
 * The chat part of the account sync. See `docs/ai/adr/2026-12-06-account-sync.md`.
 *
 * - `push` sends each marked session to `POST /api/v1/chats/batch`: the chat fields, the messages that differ from
 *   what the account holds, and the deletions. The route compares by id, so a repeated push stores nothing twice.
 * - `apply` writes account chats and messages to the sessions. A local item with a change that the account does not
 *   have stays, and the next push sends it.
 */
export function createChatSyncKind(options: ChatSyncKindOptions): SyncKind {
  const { host, states } = options
  /** The sessions that the account refused, by the revision that it refused. A new local change tries again. */
  const refusedRevisions = new Map<string, { revision: number | undefined, reason: SyncRefusalReason }>()
  /**
   * The sessions with a message that stays on the device, with the reason: a message larger than one request, or an
   * image that the account refused. The rest of such a session is in the account.
   */
  const heldSessions = new Map<string, SyncRefusalReason>()
  /** A push of this run found messages that the device lost. */
  let lostMessagesFound = false

  /** Each request checks the account again, so nothing of one account goes to the account that signs in during a run. */
  function fetchOf(context: SyncRunContext): typeof fetch {
    return async (input, init) => {
      if (!context.isCurrent())
        throw new Error('The account changed during the sync')
      return options.fetch(input, init)
    }
  }

  async function writeBatch(chats: ChatBatchInput[], context: SyncRunContext, redaction?: AbortSignal): Promise<BatchWriteChatsResponse> {
    const timeout = AbortSignal.timeout(options.requestTimeoutMs ?? 60_000)
    const response = await fetchOf(context)(new URL('/api/v1/chats/batch', options.serverUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chats }),
      signal: redaction ? AbortSignal.any([timeout, redaction]) : timeout,
    })
    return parse(BatchWriteChatsResponseSchema, await readAccountResponse(response))
  }

  interface PreparedSession {
    sessionId: string
    revision: number | undefined
    chat: ChatBatchInput
    /** The state of the chat in the account after the requests succeed. */
    nextState: ChatSyncState
    /** The deletion records that this push sends. A successful push clears them. */
    sentDeletions: string[]
    /** The account holds messages that the device lost. */
    lostMessages: boolean
    /** Why a message of the session stays on the device, when the account refused one of its images. */
    heldReason?: SyncRefusalReason
  }

  /** The reason when the account refuses an image for good, for example over the size limit. A retry cannot fix it. */
  function attachmentRefusalOf(error: unknown): SyncRefusalReason | undefined {
    if (error instanceof ValiError)
      return 'invalid'
    if (error instanceof HttpResponseError)
      return refusalReasonOf(error.status)
    return undefined
  }

  async function prepareSession(meta: ChatSessionMeta, context: SyncRunContext): Promise<PreparedSession | undefined> {
    const record = await host.readSession(meta.sessionId)
    if (!record)
      return undefined
    const state = await states.getChatState(context.userId, meta.sessionId)
    const { fields, hash } = await projectChat(record.meta)
    const nextState: ChatSyncState = { chat: hash, messages: {} }
    const messages: ChatBatchMessage[] = []
    const attachmentOptions = { apiFetch: fetchOf(context), serverUrl: options.serverUrl }
    let heldReason: SyncRefusalReason | undefined

    for (const message of record.messages) {
      if (!isAccountSyncableMessage(message))
        continue
      let projected: ProjectedMessage | undefined
      try {
        projected = await projectMessage(context.userId, message, record.meta.createdAt)
      }
      catch (error) {
        console.warn('[chat-sync] a message stays on this device:', errorMessageFrom(error))
      }
      if (!projected)
        continue
      if (state.messages[message.id] === projected.hash) {
        nextState.messages[message.id] = projected.hash
        continue
      }

      // The images upload first. The message then travels with its neighbors and keeps its place.
      try {
        for (const [index, ref] of projected.imageRefs.entries())
          await uploadCloudAttachment(projected.batch.mediaIds![index], ref, attachmentOptions)
      }
      catch (error) {
        const reason = attachmentRefusalOf(error)
        if (!reason)
          throw error
        // A refused image keeps its message on the device. The other messages and chats still go.
        heldReason ??= reason
        continue
      }
      messages.push(projected.batch)
      nextState.messages[message.id] = projected.hash
    }

    // Only a deletion record of the user sends a deletion. A message that the account holds and the device lacks
    // without a record is a lost message: it leaves the state, and a read from the start downloads it again.
    const deletedIds = new Set(record.meta.deletedMessageIds ?? [])
    // A retry can still restore these messages. The account keeps them until the retry settles.
    const provisionalIds = new Set(record.meta.provisionalDeletedMessageIds ?? [])
    let lostMessages = false
    for (const messageId of Object.keys(state.messages)) {
      if (messageId in nextState.messages)
        continue
      if (deletedIds.has(messageId))
        messages.push({ id: messageId, deleted: true })
      else if (provisionalIds.has(messageId))
        nextState.messages[messageId] = state.messages[messageId]
      else
        lostMessages = true
    }
    // A deletion of a message that never reached the account is sent too. The account ignores an unknown id.
    for (const messageId of deletedIds) {
      if (!(messageId in state.messages) && !(messageId in nextState.messages))
        messages.push({ id: messageId, deleted: true })
    }

    return { sessionId: meta.sessionId, revision: record.meta.syncDirty, chat: { ...fields, messages }, nextState, sentDeletions: [...deletedIds], lostMessages, ...(heldReason ? { heldReason } : {}) }
  }

  /** Sends prepared sessions. A refused request with several chats is sent again chat by chat, to find the refused one. */
  async function sendPrepared(prepared: PreparedSession[], context: SyncRunContext, refused: SyncRefusedItem[], redaction: AbortSignal) {
    const { requests, skippedMessageIds } = splitBatchRequests(prepared.map(item => item.chat))
    const revisions = new Map(prepared.map(item => [item.sessionId, item.revision]))
    const stale = new Set<string>()
    const refusedChatIds = new Map<string, SyncRefusalReason>()

    // Uploads, earlier parts of a split session and failed batches all give the user time to edit the text.
    async function send(chats: ChatBatchInput[]): Promise<void> {
      if (redaction.aborted || !context.isCurrent() || !options.isEnabled())
        return
      const metas = new Map(host.sessionMetas(context.userId).map(meta => [meta.sessionId, meta]))
      const request = chats.filter(({ id }) => {
        const meta = metas.get(id)
        if (!meta || host.staysLocal(meta) || meta.syncDirty !== revisions.get(id))
          stale.add(id)
        return !stale.has(id)
      })
      if (!request.length)
        return
      try {
        await writeBatch(request, context, redaction)
      }
      catch (error) {
        if (redaction.aborted)
          return
        const reason = error instanceof AccountSyncRequestError ? refusalReasonOf(error.status) : undefined
        if (!reason)
          throw error
        if (request.length === 1) {
          refusedChatIds.set(request[0].id, reason)
          return
        }
        for (const chat of request)
          await send([chat])
      }
    }

    for (const request of requests)
      await send(request)

    const skipped = new Set(skippedMessageIds)
    for (const item of prepared) {
      if (redaction.aborted || !context.isCurrent() || !options.isEnabled())
        return
      if (stale.has(item.sessionId))
        continue
      const reason = refusedChatIds.get(item.sessionId)
      if (reason) {
        refusedRevisions.set(item.sessionId, { revision: item.revision, reason })
        refused.push({ id: item.sessionId, reason })
        continue
      }
      // A message that is larger than one request, or with a refused image, stays on the device. The status reports
      // its session until a push of the session sends each message.
      heldSessions.delete(item.sessionId)
      if (item.heldReason)
        heldSessions.set(item.sessionId, item.heldReason)
      for (const messageId of skipped) {
        if (messageId in item.nextState.messages) {
          delete item.nextState.messages[messageId]
          heldSessions.set(item.sessionId, 'too-large')
        }
      }
      await states.saveChatState(context.userId, item.sessionId, item.nextState)
      await host.markPushed(item.sessionId, item.revision, item.sentDeletions)
      if (item.lostMessages)
        lostMessagesFound = true
      refusedRevisions.delete(item.sessionId)
    }
  }

  async function push(context: SyncRunContext): Promise<SyncPushResult> {
    lostMessagesFound = false
    const refused: SyncRefusedItem[] = []
    const candidates = () => host.sessionMetas(context.userId).filter(meta => !host.staysLocal(meta))
    // A session that the account never got has no mark after an update of the app. It needs a first push.
    const needsPush = (meta: ChatSessionMeta) => meta.syncDirty !== undefined || !meta.cloudChatId

    if (!options.isEnabled())
      return { pending: candidates().filter(needsPush).length, refused }

    const deletedChatIds = await host.deletedChatIds(context.userId)
    for (let start = 0; start < deletedChatIds.length; start += SESSIONS_PER_STEP) {
      const chatIds = deletedChatIds.slice(start, start + SESSIONS_PER_STEP)
      if (!context.isCurrent() || !options.isEnabled())
        return { pending: candidates().filter(needsPush).length, refused }
      await writeBatch(chatIds.map(id => ({ id, deleted: true as const, messages: [] })), context)
      for (const chatId of chatIds)
        await states.removeChatState(context.userId, chatId)
      await host.forgetDeletedChats(context.userId, chatIds)
    }

    // Sessions and messages can arrive during a run, for example from an import. Each round reads the marks again.
    const attempted = new Set<string>()
    for (;;) {
      if (!context.isCurrent() || !options.isEnabled())
        return { pending: candidates().filter(needsPush).length, refused }
      const metas = candidates()
        .filter(meta => needsPush(meta) && !attempted.has(meta.sessionId))
        .filter((meta) => {
          const earlier = refusedRevisions.get(meta.sessionId)
          if (!earlier)
            return true
          if (earlier.revision !== meta.syncDirty) {
            refusedRevisions.delete(meta.sessionId)
            return true
          }
          refused.push({ id: meta.sessionId, reason: earlier.reason })
          attempted.add(meta.sessionId)
          return false
        })
        .slice(0, SESSIONS_PER_STEP)
      if (metas.length === 0)
        break

      const redaction = host.redactionSignal()
      const prepared: PreparedSession[] = []
      for (const meta of metas) {
        attempted.add(meta.sessionId)
        if (redaction.aborted || !context.isCurrent() || !options.isEnabled())
          return { pending: candidates().filter(needsPush).length, refused }
        const item = await prepareSession(meta, context)
        if (item)
          prepared.push(item)
      }
      if (redaction.aborted || !context.isCurrent() || !options.isEnabled())
        return { pending: candidates().filter(needsPush).length, refused }
      await sendPrepared(prepared, context, refused, redaction)
    }

    const sessionIds = new Set(candidates().map(meta => meta.sessionId))
    for (const [sessionId, reason] of heldSessions) {
      if (!sessionIds.has(sessionId))
        heldSessions.delete(sessionId)
      else if (!refused.some(item => item.id === sessionId))
        refused.push({ id: sessionId, reason })
    }
    return {
      pending: candidates().filter(meta => needsPush(meta) && !refusedRevisions.has(meta.sessionId)).length,
      refused,
      ...(lostMessagesFound ? { rereadFromStart: true } : {}),
    }
  }

  async function applyChat(chatId: string, remoteChat: SyncChat | undefined, remoteMessages: SyncMessage[], deleted: Set<string>, context: SyncRunContext) {
    // The user deleted this chat on this device, and the deletion waits for its push.
    if (deleted.has(chatId))
      return

    const metas = host.sessionMetas(context.userId)
    const localMeta = metas.find(meta => meta.sessionId === chatId)
    if (remoteChat?.deletedAt) {
      if (localMeta && !host.staysLocal(localMeta))
        await host.removeSession(chatId)
      await states.removeChatState(context.userId, chatId)
      return
    }
    if (localMeta && host.staysLocal(localMeta))
      return

    const characterId = remoteChat ? characterIdOfRemoteChat(remoteChat) : undefined
    // A local session holds one character. A chat with no character or with many stays in the account.
    if (!localMeta && !characterId)
      return

    const state = await states.getChatState(context.userId, chatId)
    const record = localMeta ? await host.readSession(chatId) : undefined
    const nextState: ChatSyncState = { chat: state.chat, messages: { ...state.messages } }
    let localDiffers = false

    // The chat fields. A local value that the account does not have stays, and the next push sends it.
    let chatFields: Partial<ChatSessionMeta> | undefined
    /** The compared fields of the session that the plan read, to find a local rename, pin, or archive during the downloads. */
    const comparedChatFields = (meta: ChatSessionMeta | undefined) => stableStringify(meta && { title: meta.title, pinnedAt: meta.pinnedAt, archivedAt: meta.archivedAt, imported: meta.imported })
    const expectedChatFields = comparedChatFields(record?.meta)
    let chatConflicted = false
    if (remoteChat) {
      const remoteHash = await hashOfRemoteChat(remoteChat)
      const localHash = record ? (await projectChat(record.meta)).hash : undefined
      if (remoteHash !== state.chat) {
        nextState.chat = remoteHash
        if (!record || localHash === state.chat || localHash === remoteHash) {
          chatFields = {
            title: remoteChat.title ?? undefined,
            pinnedAt: remoteChat.pinnedAt === null ? undefined : Date.parse(remoteChat.pinnedAt),
            archivedAt: remoteChat.archivedAt === null ? undefined : Date.parse(remoteChat.archivedAt),
            imported: importOriginOf(remoteChat.metadata),
          }
        }
        else {
          localDiffers = true
        }
      }
    }

    // The messages. `expected` holds each local message that the plan read, to find a local write during the downloads.
    const localById = new Map((record?.messages ?? []).flatMap(message => message.id ? [[message.id, message] as const] : []))
    const upserts: SyncMessage[] = []
    const removals: string[] = []
    const expected = new Map<string, string | undefined>()
    for (const remote of remoteMessages) {
      const local = localById.get(remote.id)
      if (remote.deletedAt !== null) {
        delete nextState.messages[remote.id]
        if (local) {
          removals.push(remote.id)
          expected.set(remote.id, stableStringify(local))
        }
        continue
      }

      const remoteHash = await hashOfRemoteMessage(remote)
      const known = state.messages[remote.id]
      if (remoteHash === known)
        continue
      nextState.messages[remote.id] = remoteHash
      if (!local) {
        // The user deleted the message on this device, or a retry removed it for now. The deletion waits for its push.
        if (record?.meta.deletedMessageIds?.includes(remote.id) || record?.meta.provisionalDeletedMessageIds?.includes(remote.id))
          localDiffers = true
        // Without a deletion record the device lost the message, so it takes the account copy.
        else
          upserts.push(remote)
        expected.set(remote.id, undefined)
        continue
      }

      const projected = isAccountSyncableMessage(local) ? await projectMessage(context.userId, local, record!.meta.createdAt).catch(() => undefined) : undefined
      if (projected?.hash === remoteHash)
        continue
      if (projected?.hash === known) {
        upserts.push(remote)
        expected.set(remote.id, stableStringify(local))
      }
      else {
        localDiffers = true
      }
    }

    const attachmentRefs = upserts.some(message => message.attachments.length > 0)
      ? await downloadCloudMessageAttachments(upserts, chatId, { apiFetch: fetchOf(context), serverUrl: options.serverUrl })
      : new Map<string, string>()
    if (!context.isCurrent())
      return

    // The user can delete the chat during the downloads above. Its deletion then waits for the push, and the chat must
    // not come back.
    if ((await host.deletedChatIds(context.userId)).includes(chatId))
      return

    const conflicted: string[] = []
    if (chatFields || upserts.length > 0 || removals.length > 0 || (!record && remoteChat)) {
      await host.updateSession(chatId, (current) => {
        if (!context.isCurrent())
          return undefined
        // A session of the plan that is gone was removed on this device since the plan.
        if (!current && (!remoteChat || record))
          return undefined
        // A rename, a pin, or an archive on the device since the plan stays. The next push sends it.
        chatConflicted = Boolean(chatFields) && comparedChatFields(current?.meta) !== expectedChatFields
        const meta: ChatSessionMeta = current
          ? { ...current.meta, ...(chatConflicted ? {} : chatFields) }
          : {
              sessionId: chatId,
              userId: context.userId,
              characterId: characterId!,
              createdAt: Date.parse(remoteChat!.createdAt),
              updatedAt: Date.parse(remoteChat!.updatedAt),
              ...chatFields,
            }
        // The session moves with the chat when the account moved the chat to another character.
        if (characterId)
          meta.characterId = characterId
        if (remoteChat && Date.parse(remoteChat.updatedAt) > meta.updatedAt)
          meta.updatedAt = Date.parse(remoteChat.updatedAt)
        meta.cloudChatId = chatId

        const messages = [...current?.messages ?? []]
        const indexOf = (id: string) => messages.findIndex(message => message.id === id)
        // A message that changed on the device since the plan keeps its local content. The next push sends it.
        const unchanged = (id: string) => {
          const index = indexOf(id)
          const now = index < 0 ? undefined : stableStringify(messages[index])
          if (now === expected.get(id))
            return true
          conflicted.push(id)
          return false
        }

        for (const id of removals) {
          if (unchanged(id))
            messages.splice(indexOf(id), 1)
        }
        // A chat sorts by the written time, then by `seq`. Equal times are common, for example in an import, and
        // the items of one page or event can come in another order.
        const ordered = [...upserts].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq)
        for (const remote of ordered) {
          if (!unchanged(remote.id))
            continue
          const local = remoteMessageToLocal(remote, attachmentRefs)
          const index = indexOf(remote.id)
          if (index < 0)
            insertByTime(messages, local)
          else
            messages[index] = local
        }
        return { meta, messages }
      })
    }

    if (!context.isCurrent())
      return

    for (const id of conflicted)
      nextState.messages[id] = state.messages[id]
    await states.saveChatState(context.userId, chatId, nextState)
    if (localDiffers || chatConflicted || conflicted.length > 0)
      await host.markChanged(chatId)
  }

  return {
    key: 'chats',
    categories: ['chat', 'message'],
    push,

    async apply(changes: SyncChangeSet, context: SyncRunContext) {
      const chatsById = new Map(changes.chats.map(chat => [chat.id, chat]))
      const messagesByChatId = Map.groupBy(changes.messages, message => message.chatId)
      const chatIds = new Set([...chatsById.keys(), ...messagesByChatId.keys()])
      if (chatIds.size === 0)
        return

      const deleted = new Set(await host.deletedChatIds(context.userId))
      for (const chatId of chatIds) {
        if (!context.isCurrent())
          return
        await applyChat(chatId, chatsById.get(chatId), messagesByChatId.get(chatId) ?? [], deleted, context)
      }
    },

    async reset(context: SyncRunContext) {
      // The account lost its change rows. The device keeps each chat and sends it again, so nothing of the user is lost.
      await states.clearChatStates(context.userId)
      refusedRevisions.clear()
      heldSessions.clear()
      for (const meta of host.sessionMetas(context.userId)) {
        if (!host.staysLocal(meta))
          await host.markChanged(meta.sessionId)
      }
    },
  }
}
