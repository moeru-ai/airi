import type { ChatAssistantMessage } from '@proj-airi/core-agent'
import type { SyncChat, SyncMessage } from '@proj-airi/server-sdk-shared/v2'

import type { ChatHistoryItem } from '../../types/chat'
import type { ChatSessionImportOrigin, ChatSessionMeta } from '../../types/chat-session'
import type { ChatBatchInput } from './batch-requests'

import { BATCH_WRITE_MAX_MEDIA, MESSAGE_EXTRA_MAX_LENGTH } from '@proj-airi/server-sdk-shared/v2'
import { object, optional, safeParse, string } from 'valibot'

import { sha256Hex } from '../file-transfer/transfer'
import { cloudAttachmentIdOf } from './attachment-id'
import { imageAttachmentRefsOf } from './attachments'
import { extractMessageText, wireMessageToLocal } from './wire-message'

export type ChatBatchMessage = ChatBatchInput['messages'][number]
/** A message that the batch route adds or changes. The other form of a batch message is a deletion. */
export type ChatBatchStoredMessage = Extract<ChatBatchMessage, { role: string }>

/** A local message that the account can hold. */
export type AccountSyncableMessage = Extract<ChatHistoryItem, { role: 'user' | 'assistant' }> & { id: string }

/**
 * Whether a message syncs to the account.
 *
 * A user message, a notice, and each reply of the character sync, an interrupted reply too. A tool, system, or error
 * message is a record of one run and stays on the device. A message with a recording stays too: the account stores
 * images only.
 */
export function isAccountSyncableMessage(message: ChatHistoryItem): message is AccountSyncableMessage {
  if (!message.id || (message.role !== 'user' && message.role !== 'assistant'))
    return false
  if (message.role === 'user' && Array.isArray(message.content) && message.content.some(part => part.type === 'input_audio'))
    return false
  return true
}

/** JSON text with the keys of each object in one order. The account returns the keys of stored JSON in its own order. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map(item => stableStringify(item ?? null)).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

async function hashOf(value: unknown) {
  return sha256Hex(new Blob([stableStringify(value)]))
}

/**
 * The content of a message that plain text cannot hold. A device that receives the message builds its local form from it.
 *
 * A reply that is one run of text needs no `extra`: its text is the content. The provider transcripts stay out. They
 * are large, and the device that continues the chat works without them.
 */
export function messageExtraOf(message: AccountSyncableMessage): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {}
  if (message.role === 'assistant') {
    const assistant: ChatAssistantMessage = message
    if (assistant.slices?.some(slice => slice.type !== 'text')) {
      extra.slices = assistant.slices
      if (assistant.tool_results?.length)
        extra.toolResults = assistant.tool_results
    }
    if (assistant.categorization?.reasoning)
      extra.reasoning = assistant.categorization.reasoning
    if (assistant.citations?.length)
      extra.citations = assistant.citations
    if (assistant.interrupted)
      extra.interrupted = true
    if (assistant.proactive)
      extra.proactive = assistant.proactive
  }
  else {
    if (message.notice)
      extra.notice = message.notice
    // The recipe that the code word of the message named, so a retry on another device names the same one.
    if (message.commandRecipeId)
      extra.commandRecipeId = message.commandRecipeId
    if (message.commandText !== undefined)
      extra.commandText = message.commandText
  }

  if (Object.keys(extra).length === 0)
    return undefined
  // The server refuses a larger `extra`. The results of tool calls are the large part, so they go first.
  if (JSON.stringify(extra).length > MESSAGE_EXTRA_MAX_LENGTH) {
    delete extra.toolResults
    delete extra.slices
  }
  if (Object.keys(extra).length === 0 || JSON.stringify(extra).length > MESSAGE_EXTRA_MAX_LENGTH)
    return undefined
  return extra
}

/** The parts of a message that the account compares. The time is not one of them: the server never changes it. */
function comparedMessageParts(message: { role: string, content: string, mediaIds: readonly string[], replyToMessageId?: string | null, extra?: Record<string, unknown> | null }) {
  return {
    role: message.role,
    content: message.content,
    mediaIds: message.mediaIds,
    replyToMessageId: message.replyToMessageId ?? null,
    extra: message.extra ?? null,
  }
}

export interface ProjectedMessage {
  /** The message as the batch route takes it. */
  batch: ChatBatchStoredMessage
  /** The images of the message, in the order of `batch.mediaIds`. The sender uploads them before the request. */
  imageRefs: string[]
  /** Equal for a local message and for the account message that holds the same content. */
  hash: string
}

/**
 * The form of a local message for the account, or nothing for a message that the account cannot take.
 *
 * @param fallbackCreatedAt - The time of a message that has none, for example an imported one. The session time.
 */
export async function projectMessage(userId: string, message: AccountSyncableMessage, fallbackCreatedAt: number): Promise<ProjectedMessage | undefined> {
  const imageRefs = imageAttachmentRefsOf(message)
  const content = extractMessageText(message)
  const extra = messageExtraOf(message)
  if (!content && imageRefs.length === 0 && !extra)
    return undefined
  if (imageRefs.length > BATCH_WRITE_MAX_MEDIA)
    return undefined

  const mediaIds = await Promise.all(imageRefs.map((ref, index) => cloudAttachmentIdOf(userId, message.id, index, ref)))
  const batch: ChatBatchStoredMessage = {
    id: message.id,
    role: message.role,
    content,
    ...(mediaIds.length ? { mediaIds } : {}),
    ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
    ...(extra ? { extra } : {}),
    createdAt: new Date(message.createdAt ?? fallbackCreatedAt).toISOString(),
  }
  return {
    batch,
    imageRefs,
    hash: await hashOf(comparedMessageParts({ ...batch, mediaIds })),
  }
}

/** The hash of an account message. It equals the hash of the local message with the same content. */
export function hashOfRemoteMessage(remote: SyncMessage) {
  return hashOf(comparedMessageParts({ ...remote, mediaIds: remote.attachments.map(attachment => attachment.id) }))
}

/**
 * The local form of an account message.
 *
 * @param attachmentRefs - The local reference of each downloaded attachment, by its id.
 */
export function remoteMessageToLocal(remote: SyncMessage, attachmentRefs: ReadonlyMap<string, string>): ChatHistoryItem {
  const local = wireMessageToLocal(remote, attachmentRefs)
  const extra = remote.extra
  if (!extra)
    return local

  if (local.role === 'assistant') {
    const assistant: ChatAssistantMessage = local
    // The device that wrote the reply made these values. This device only stores and shows them.
    if (Array.isArray(extra.slices))
      assistant.slices = extra.slices as ChatAssistantMessage['slices']
    if (Array.isArray(extra.toolResults))
      assistant.tool_results = extra.toolResults as ChatAssistantMessage['tool_results']
    if (typeof extra.reasoning === 'string')
      assistant.categorization = { speech: remote.content, reasoning: extra.reasoning }
    if (Array.isArray(extra.citations))
      assistant.citations = extra.citations as ChatAssistantMessage['citations']
    if (extra.interrupted === true)
      assistant.interrupted = true
    if (extra.proactive && typeof extra.proactive === 'object')
      assistant.proactive = extra.proactive as ChatAssistantMessage['proactive']
  }
  else if (local.role === 'user') {
    if (extra.notice && typeof extra.notice === 'object')
      local.notice = extra.notice as typeof local.notice
    // A retry starts this recipe only while it is on and has the code word of the message (see `commandRecipeOf`).
    if (typeof extra.commandRecipeId === 'string' && extra.commandRecipeId)
      local.commandRecipeId = extra.commandRecipeId
    if (typeof extra.commandText === 'string')
      local.commandText = extra.commandText
  }
  return local
}

const ImportOriginSchema = object({ source: string(), batchId: string() })
const ChatMetadataSchema = object({ import: optional(ImportOriginSchema) })

/** The data of a session that only clients read. The account stores it and never reads a key of it. */
export function chatMetadataOf(meta: Pick<ChatSessionMeta, 'imported'>): Record<string, unknown> | null {
  return meta.imported ? { import: { source: meta.imported.source, batchId: meta.imported.batchId } } : null
}

/** The import mark in the client metadata of an account chat. */
export function importOriginOf(metadata: SyncChat['metadata']): ChatSessionImportOrigin | undefined {
  const parsed = safeParse(ChatMetadataSchema, metadata ?? {})
  return parsed.success ? parsed.output.import : undefined
}

function comparedChatParts(chat: { title: string | null, pinnedAt: number | null, archivedAt: number | null, metadata: Record<string, unknown> | null }) {
  return { title: chat.title || null, pinnedAt: chat.pinnedAt, archivedAt: chat.archivedAt, metadata: chat.metadata }
}

/** The chat fields of a local session as the batch route takes them, and their hash. */
export async function projectChat(meta: ChatSessionMeta) {
  const metadata = chatMetadataOf(meta)
  const fields = {
    id: meta.sessionId,
    title: meta.title || null,
    createdAt: new Date(meta.createdAt).toISOString(),
    updatedAt: new Date(meta.updatedAt).toISOString(),
    characterId: meta.characterId,
    pinnedAt: meta.pinnedAt === undefined ? null : new Date(meta.pinnedAt).toISOString(),
    archivedAt: meta.archivedAt === undefined ? null : new Date(meta.archivedAt).toISOString(),
    metadata,
  } satisfies Omit<ChatBatchInput, 'messages'>
  return {
    fields,
    hash: await hashOf(comparedChatParts({ title: fields.title, pinnedAt: meta.pinnedAt ?? null, archivedAt: meta.archivedAt ?? null, metadata })),
  }
}

/** The hash of an account chat. It equals the hash of the local session with the same title, marks, and metadata. */
export function hashOfRemoteChat(remote: SyncChat) {
  return hashOf(comparedChatParts({
    title: remote.title,
    pinnedAt: remote.pinnedAt === null ? null : Date.parse(remote.pinnedAt),
    archivedAt: remote.archivedAt === null ? null : Date.parse(remote.archivedAt),
    metadata: remote.metadata,
  }))
}
