import type { TaskContextOwner } from '../../libs/task-context-storage'
import type { RequestComposition } from '../../stores/devtools/context-prompt-projection'
import type { ChatSessionRecord, ChatSessionsIndex } from '../../types/chat-session'
import type { MemoryErasureCommit } from '../../types/memory'

import { getBootProfileId, isIndexedDbAvailable, profileDatabase, rawLocalStorage } from '@proj-airi/stage-shared/storage'
import { isEqual, omit } from 'es-toolkit'

import * as v from 'valibot'

import { chatAssetIdsOf, extractInlineChatAssets } from '../../libs/chat-assets'
import { extractMessageText } from '../../libs/chat-sync/wire-message'
import { sha256Hex } from '../../libs/file-transfer/transfer'
import { sessionTaskContextKey, taskScopeMarkerSchema } from '../../libs/task-context-storage'
import { storage } from '../storage'
import { chatAssetsRepo } from './chat-assets.repo'
import { memoryRepo } from './memory.repo'

const tombstoneKey = (userId: string) => `local:chat/tombstones/${userId}`
const outboxKey = (userId: string) => `local:chat/outbox/${userId}`
const taskScopeKey = (sessionId: string) => `local:chat/task-scope/${sessionId}`
const contextCompositionKey = (sessionId: string) => `local:chat/context-composition/${sessionId}`

/** A memory erasure edits text in place. It cannot delete messages or change their identities. */
export interface MemoryRedaction {
  sessionId: string
  before: ChatSessionRecord['messages']
  after: ChatSessionRecord['messages']
  persona?: string
  task?: boolean
}

/** A memory erasure must commit the chat edits and the memory markers together. */
async function transactChats<T>(run: () => Promise<T>) {
  if (!isIndexedDbAvailable())
    return run()
  const db = profileDatabase(getBootProfileId())
  return db.transaction('rw', db.sync_meta, db.memories, run)
}

/** Device-local send policy, independently durable from the optional UI sidecar and index snapshots. */
export interface ChatTaskScopeMarker {
  version: 1
  key: string
  incarnation: string
  enabled: boolean
}

/**
 * What the last request of a chat held, by name and size. The context panel reads it when the live projection is gone,
 * for example after a restart. It stays on this device.
 */
export interface ChatContextComposition extends RequestComposition {
  /** The round of the reply that the request made. A composition whose round is not the last one is out of date. */
  roundId: string
}

/**
 * Pending cloud send. Persisted in IDB so a tab close / reload / offline
 * window does not drop messages the user has already typed locally.
 *
 * `cloudChatId` is captured snapshot-style at enqueue time when known;
 * when absent (session not yet reconciled), drain looks it up from the
 * live `sessionMetas` ref and skips the entry until the mapping lands.
 */
export interface ChatSendOutboxEntry {
  /** Stable id matching the local message; reused on every retry so the server can dedup. */
  messageId: string
  sessionId: string
  cloudChatId?: string
  role: 'user' | 'assistant'
  content: string
  attachments?: { id: string, ref: string }[]
  replyToMessageId?: string
  attempts: number
  lastError?: string
  queuedAt: number
}

type ChatSendOutboxMessage = Omit<ChatSendOutboxEntry, 'attachments'> & { imageRefs?: string[] }

/** Asset IDs that each session already owns in this window. A save adds the session as owner only for new IDs. */
const ownedAssets = new Map<string, Set<string>>()

async function retainAssets(sessionId: string, record: ChatSessionRecord) {
  const owned = ownedAssets.get(sessionId) ?? new Set<string>()
  const added = [...chatAssetIdsOf(record.messages)].filter(id => !owned.has(id))
  if (!added.length)
    return
  await chatAssetsRepo.retain(added, sessionId)
  added.forEach(id => owned.add(id))
  ownedAssets.set(sessionId, owned)
}

export const chatSessionsRepo = {
  async getTaskScope(sessionId: string) {
    return await storage.getItemRaw<unknown>(taskScopeKey(sessionId))
  },

  async saveTaskScope(sessionId: string, marker: ChatTaskScopeMarker) {
    await storage.setItemRaw(taskScopeKey(sessionId), marker)
  },

  async getContextComposition(sessionId: string) {
    return await storage.getItemRaw<ChatContextComposition>(contextCompositionKey(sessionId))
  },

  /** Leaves out the text of each section. A copy of it here can outlive a deleted message, a memory, or a revoked reference. */
  async saveContextComposition(sessionId: string, composition: ChatContextComposition) {
    const sections = composition.breakdown.sections.map(section => omit(section, ['preview']))
    await storage.setItemRaw(contextCompositionKey(sessionId), { ...composition, breakdown: { ...composition.breakdown, sections } })
  },

  async getIndex(userId: string) {
    const key = `local:chat/index/${userId}`
    return await storage.getItemRaw<ChatSessionsIndex>(key)
  },

  async saveIndex(index: ChatSessionsIndex) {
    const key = `local:chat/index/${index.userId}`
    await storage.setItemRaw(key, index)
  },

  /** A record that still holds image or audio bytes moves them into the asset store and is saved with references. */
  async getSession(sessionId: string) {
    const key = `local:chat/sessions/${sessionId}`
    const record = await storage.getItemRaw<ChatSessionRecord>(key)
    if (!record)
      return record
    const messages = await extractInlineChatAssets(record.messages, sessionId)
    if (messages === record.messages)
      return record
    const migrated = { ...record, messages }
    await this.saveSession(sessionId, migrated)
    return migrated
  },

  /**
   * The messages of a stored session, for a search over conversations that are not loaded. It only reads: unlike
   * `getSession`, it does not move inline assets, so a search never writes a record.
   */
  async getSessionMessages(sessionId: string) {
    const record = await storage.getItemRaw<ChatSessionRecord>(`local:chat/sessions/${sessionId}`)
    return record?.messages
  },

  /**
   * Compare every preview with its original before changing any record. Editing text keeps message and asset IDs.
   * A stale preview returns null. A storage failure aborts the IndexedDB transaction.
   */
  async redactMessages(
    scopeId: string,
    accountId: string | null,
    changes: MemoryRedaction[],
    prepare: (record: ChatSessionRecord) => ChatSessionRecord['meta'],
    isCurrent: () => boolean,
    erasures?: MemoryErasureCommit,
  ) {
    if (erasures && changes.length && !isIndexedDbAvailable())
      return null
    const stale = new Error('Chat changed during memory erasure')
    return transactChats(async () => {
      if (!changes.length) {
        if (!isCurrent() || (erasures && !await memoryRepo.commitErasure(erasures)))
          return null
        if (!isCurrent())
          throw stale
        return []
      }
      const index = await this.getIndex(scopeId)
      if (!index || index.userId !== scopeId)
        return null
      const records = new Map<string, ChatSessionRecord>()
      const replacements = new Map<string, Map<string, string>>()
      for (const { sessionId, before, after, persona, task } of changes) {
        const record = await storage.getItemRaw<ChatSessionRecord>(`local:chat/sessions/${sessionId}`)
        if (!record || records.has(sessionId))
          return null
        const { meta, messages } = record
        const indexed = index.characters[meta.characterId]?.sessions[sessionId]
        if (!indexed || indexed.createdAt !== meta.createdAt || meta.sessionId !== sessionId || meta.userId !== scopeId
          || indexed.sessionId !== sessionId || indexed.userId !== scopeId || indexed.characterId !== meta.characterId
          || (persona !== undefined && persona !== meta.characterId)
          || (task !== undefined && task !== Boolean(meta.recipeId || meta.task))
          || !isEqual(messages, before) || before.length !== after.length) {
          return null
        }
        const texts = new Map<string, string>()
        for (const [position, original] of before.entries()) {
          const next = after[position]
          if (!next || next.role !== original.role || next.id !== original.id)
            return null
          if (original.id && !isEqual(original, next))
            texts.set(original.id, extractMessageText(next))
        }
        replacements.set(sessionId, texts)
        records.set(sessionId, { meta: prepare({ meta, messages: after }), messages: after })
      }
      const outbox = accountId ? await this.getOutbox(accountId) : []
      if (!isCurrent())
        return null
      for (const [sessionId, record] of records) {
        index.characters[record.meta.characterId].sessions[sessionId] = record.meta
        await storage.setItemRaw(`local:chat/sessions/${sessionId}`, record)
      }
      if (accountId && outbox.length) {
        let changed = false
        const updated = outbox.flatMap((row) => {
          const content = replacements.get(row.sessionId)?.get(row.messageId)
          if (content === undefined)
            return [row]
          changed = true
          if (!content && !row.attachments?.length)
            return []
          const { lastError: _lastError, ...delivery } = row
          return [{ ...delivery, content, attempts: 0 }]
        })
        if (changed)
          await storage.setItemRaw(outboxKey(accountId), updated)
      }
      await this.saveIndex(index)
      if (erasures && !await memoryRepo.commitErasure(erasures))
        throw stale
      // Reject inside the transaction to roll back the records and outbox if a new turn arrived during the writes.
      if (!isCurrent())
        throw stale
      return [...records.values()]
    }).catch((error: unknown) => {
      if (error === stale)
        return null
      throw error
    })
  },

  /**
   * The session becomes an owner of every asset that its messages reference.
   * A copied message, for example in a fork or an import, then keeps its asset after the source session is deleted.
   */
  async saveSession(sessionId: string, record: ChatSessionRecord) {
    const key = `local:chat/sessions/${sessionId}`
    await retainAssets(sessionId, record)
    await storage.setItemRaw(key, record)
  },

  /**
   * The session stops owning the listed assets, for example after one of its messages is deleted.
   * An asset that no other session owns is deleted.
   */
  async releaseAssets(sessionId: string, ids: Iterable<string>) {
    const released = [...ids]
    if (!released.length)
      return
    await chatAssetsRepo.release(released, sessionId)
    released.forEach(id => ownedAssets.get(sessionId)?.delete(id))
  },

  // Cleanup
  /** Delete only the stored conversation named by the caller's owner and creation time. */
  async deleteSession(sessionId: string, owner: TaskContextOwner) {
    const recordKey = `local:chat/sessions/${sessionId}`
    // Read the stored identity without getSession(), which can migrate inline message assets.
    const record = await storage.getItemRaw<Partial<Pick<ChatSessionRecord, 'meta'>>>(recordKey)
    if (!record)
      return

    const key = sessionTaskContextKey(sessionId, owner)
    if (record.meta?.sessionId !== sessionId || sessionTaskContextKey(sessionId, record.meta) !== key)
      throw new Error('The stored chat does not match the deletion target.')

    const marker = await this.getTaskScope(sessionId)
    if (marker != null) {
      const parsed = v.safeParse(taskScopeMarkerSchema, marker)
      if (!parsed.success || parsed.output.key !== key)
        throw new Error('The stored task scope does not match the deletion target.')
    }

    try {
      const sidecars = rawLocalStorage()
      if (!sidecars && marker != null)
        throw new Error('Local task storage is unavailable.')
      sidecars?.removeItem(key)
    }
    catch (error) {
      // An anchored working set must keep its record and marker if removal fails.
      if (marker != null)
        throw error
      // Optional localStorage must not block deletion of an ordinary conversation.
    }
    await storage.removeItem(recordKey)
    await storage.removeItem(taskScopeKey(sessionId))
    await storage.removeItem(contextCompositionKey(sessionId))
    ownedAssets.delete(sessionId)
    await chatAssetsRepo.releaseOwner(sessionId)
  },

  /**
   * Cloud-delete tombstones. When a user deletes a session offline (or before
   * the fire-and-forget DELETE response arrives) the cloud row may still be
   * present on the server's next `listChats`. Without these tombstones the
   * reconcile `adopt` branch would re-import the row and the deleted session
   * would visibly reappear.
   *
   * Stored as a flat array of `cloudChatId`s per user, keyed independently of
   * the index so the data survives index rewrites.
   */
  async getTombstones(userId: string): Promise<string[]> {
    const stored = await storage.getItemRaw<string[]>(tombstoneKey(userId))
    return stored ?? []
  },

  async addTombstone(userId: string, cloudChatId: string) {
    const current = await this.getTombstones(userId)
    if (current.includes(cloudChatId))
      return
    current.push(cloudChatId)
    await storage.setItemRaw(tombstoneKey(userId), current)
  },

  async removeTombstones(userId: string, cloudChatIds: string[]) {
    if (cloudChatIds.length === 0)
      return
    const current = await this.getTombstones(userId)
    const drop = new Set(cloudChatIds)
    const next = current.filter(id => !drop.has(id))
    if (next.length === current.length)
      return
    await storage.setItemRaw(tombstoneKey(userId), next)
  },

  /**
   * Outbox of message sends pending cloud delivery. Drained on every
   * reconcile + WS-open. Survives tab close / reload — the whole point
   * of the outbox is to never lose a write that landed locally but
   * never made it to the server.
   */
  async getOutbox(userId: string): Promise<ChatSendOutboxEntry[]> {
    const stored = await storage.getItemRaw<ChatSendOutboxEntry[]>(outboxKey(userId))
    return stored ?? []
  },

  async enqueueOutbox(userId: string, { imageRefs, ...message }: ChatSendOutboxMessage) {
    const attachments = imageRefs && await Promise.all(imageRefs.map(async (ref, index) => {
      const identity = JSON.stringify([userId, message.messageId, index, ref])
      return { id: await sha256Hex(new Blob([identity])), ref }
    }))
    const entry: ChatSendOutboxEntry = { ...message, attachments }
    const current = await this.getOutbox(userId)
    // Idempotent on messageId — re-queue overwrites in place rather than
    // duplicating, so a flap between online/offline doesn't multiply rows.
    const existingIndex = current.findIndex(e => e.messageId === entry.messageId)
    if (existingIndex >= 0)
      current[existingIndex] = entry
    else
      current.push(entry)
    await storage.setItemRaw(outboxKey(userId), current)
  },

  async dequeueOutbox(userId: string, messageIds: string[]) {
    if (messageIds.length === 0)
      return
    const current = await this.getOutbox(userId)
    const drop = new Set(messageIds)
    const next = current.filter(e => !drop.has(e.messageId))
    if (next.length === current.length)
      return
    await storage.setItemRaw(outboxKey(userId), next)
  },

  async updateOutboxEntries(userId: string, updates: Array<Pick<ChatSendOutboxEntry, 'messageId' | 'attempts' | 'lastError'>>) {
    if (updates.length === 0)
      return
    const current = await this.getOutbox(userId)
    const byId = new Map(updates.map(u => [u.messageId, u]))
    let changed = false
    const next = current.map((entry) => {
      const update = byId.get(entry.messageId)
      if (!update)
        return entry
      changed = true
      return { ...entry, attempts: update.attempts, lastError: update.lastError }
    })
    if (changed)
      await storage.setItemRaw(outboxKey(userId), next)
  },

  /** Remove every outbox entry for a session. Called when the session is deleted locally. */
  async dropOutboxForSession(userId: string, sessionId: string) {
    const current = await this.getOutbox(userId)
    const next = current.filter(e => e.sessionId !== sessionId)
    if (next.length === current.length)
      return
    await storage.setItemRaw(outboxKey(userId), next)
  },

  async clear(userId: string) {
    const index = await this.getIndex(userId)
    if (index) {
      for (const [characterId, charIndex] of Object.entries(index.characters)) {
        for (const [sessionId, meta] of Object.entries(charIndex.sessions)) {
          if (meta.sessionId === sessionId && meta.userId === userId && meta.characterId === characterId)
            await this.deleteSession(sessionId, meta)
        }
      }
      await storage.removeItem(`local:chat/index/${userId}`)
    }
    await storage.removeItem(tombstoneKey(userId))
    await storage.removeItem(outboxKey(userId))
  },
}
