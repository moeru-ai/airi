import type { ChatAttachment, ChatHistoryItem, Conversation } from '@proj-airi/core-agent'

import { decodeBase64, encodeBase64 } from '@moeru/std/base64'
import { invocationsOf } from '@proj-airi/core-agent'
import { ChatImageMimeTypeSchema } from '@proj-airi/server-sdk-shared/v2'

import * as v from 'valibot'

import { chatAssetIdFrom, MAX_CHAT_ASSET_BYTES, readChatAsset } from '../../libs/chat-assets'
import { TaskContextError } from './task-errors'

type StoredUser = Extract<ChatHistoryItem, { role: 'user' }>
type ImageMime = v.InferOutput<typeof ChatImageMimeTypeSchema>
type AudioMime = 'audio/wav' | 'audio/mpeg'

type StoredMedium
  = { type: 'image', ref: string, detail?: 'auto' | 'low' | 'high' }
    | { type: 'audio', ref: string, format: 'wav' | 'mp3', transcript: string }

interface TaskInputMediaOptions {
  sessionId: string
  audioTranscriptPending?: boolean
  /** Only for calls that already used storeChatAttachments on explicit current input. */
  stored?: boolean
  signal?: AbortSignal
}

interface TaskProjectionMediaOptions {
  sessionId: string
  /** The host must supply only the current task's original journal rows. */
  userMessages: readonly ChatHistoryItem[]
  supportsVisionInput?: boolean
  signal?: AbortSignal
}

// Match the ordinary composer limits: up to four images, with a 3 MiB aggregate.
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 3 * 1024 * 1024
const ASSET_ID = /^[\da-f]{64}$/
const BASE64_CHARACTERS = /[^\dA-Z+/=]/i

function assetId(ref: unknown) {
  const id = typeof ref === 'string' ? chatAssetIdFrom(ref) : undefined
  if (!id || !ASSET_ID.test(id))
    throw new TaskContextError('media-missing', 'Task media requires a local chat asset reference')
  return id
}

function assertTranscript(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim())
    throw new TaskContextError('voice-transcript', 'Task voice input requires a completed transcript')
}

function imageMime(value: unknown): value is ImageMime {
  return v.is(ChatImageMimeTypeSchema, value)
}

function audioMime(value: unknown): value is AudioMime {
  return value === 'audio/wav' || value === 'audio/mpeg'
}

function audioFormatMime(format: string): AudioMime {
  if (format === 'wav')
    return 'audio/wav'
  if (format === 'mp3')
    return 'audio/mpeg'
  throw new TaskContextError('media-unsupported', 'Task voice input supports only WAV or MP3 recordings')
}

function hasBytes(bytes: Uint8Array, signature: readonly number[], offset = 0) {
  return signature.every((byte, index) => bytes[offset + index] === byte)
}

function assertMime(bytes: Uint8Array, mime: ImageMime | AudioMime) {
  let matches: boolean
  switch (mime) {
    case 'image/png':
      matches = hasBytes(bytes, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
      break
    case 'image/jpeg':
      matches = hasBytes(bytes, [0xFF, 0xD8, 0xFF])
      break
    case 'image/webp':
      matches = hasBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && hasBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)
      break
    case 'image/gif':
      matches = hasBytes(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
      break
    case 'audio/wav':
      matches = hasBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && hasBytes(bytes, [0x57, 0x41, 0x56, 0x45], 8)
      break
    case 'audio/mpeg':
      matches = hasBytes(bytes, [0x49, 0x44, 0x33]) || (bytes.length >= 2 && bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0)
      break
  }
  if (!matches)
    throw new TaskContextError('media-mismatch', 'Task media bytes do not match the permitted MIME type')
}

function decodeAttachment(data: unknown, limit: number) {
  if (typeof data !== 'string' || !data.length || data.length % 4 !== 0 || data.length > Math.ceil(limit / 3) * 4
    || BASE64_CHARACTERS.test(data)) {
    throw new TaskContextError('media-unsupported', 'Task media requires bounded base64 attachment data')
  }
  const padding = data.indexOf('=')
  if (padding !== -1 && (data.length - padding > 2 || /[^=]/.test(data.slice(padding))))
    throw new TaskContextError('media-unsupported', 'Task media requires bounded base64 attachment data')
  const decoded = decodeBase64(data)
  if (!decoded.length || decoded.length > limit || encodeBase64(decoded) !== data)
    throw new TaskContextError('media-unsupported', 'Task media requires bounded base64 attachment data')
  return decoded
}

function assertImageLimits(count: number, bytes: number) {
  if (count > MAX_IMAGES || bytes > MAX_IMAGE_BYTES)
    throw new TaskContextError('media-too-large', 'Task media exceeds the chat image attachment limit')
}

async function readScopedMedia(ref: string, sessionId: string, kind: 'image' | 'audio', expectedMime?: string, signal?: AbortSignal) {
  const id = assetId(ref)
  signal?.throwIfAborted()
  const record = await readChatAsset(ref).catch(() => undefined)
  signal?.throwIfAborted()
  if (!record?.owners.includes(sessionId))
    throw new TaskContextError('media-missing', 'Task media is missing or is not owned by this chat session')
  const mime = record.mimeType
  if (!imageMime(mime) && !audioMime(mime))
    throw new TaskContextError('media-unsupported', 'Task media has an unexpected MIME type')
  if ((kind === 'image' ? !imageMime(mime) : !audioMime(mime)) || (expectedMime !== undefined && mime !== expectedMime)
    || record.blob.type !== mime) {
    throw new TaskContextError('media-unsupported', 'Task media has an unexpected MIME type')
  }
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_CHAT_ASSET_BYTES
  if (!record.blob.size || record.blob.size > limit)
    throw new TaskContextError('media-too-large', 'Task media exceeds the chat attachment size limit')
  const bytes = new Uint8Array(await record.blob.arrayBuffer())
  // The same check applies when a stored row is served again after a reload.
  const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const actualId = Array.from(sha, value => value.toString(16).padStart(2, '0')).join('')
  signal?.throwIfAborted()
  if (actualId !== id)
    throw new TaskContextError('media-mismatch', 'Task media does not match its stored content identity')
  assertMime(bytes, mime)
  return { bytes, mime }
}

/**
 * Validate the ordinary attachment shape before storage, and verify its owned reference
 * again at the stored boundary. Never retain an arbitrary URL or an unowned reference.
 */
export async function assertTaskMediaInput(attachments: readonly ChatAttachment[] | undefined, options: TaskInputMediaOptions): Promise<void> {
  options.signal?.throwIfAborted()
  if (options.audioTranscriptPending)
    throw new TaskContextError('voice-transcript', 'Task voice input requires a completed transcript before submitting')
  if (attachments === undefined)
    return
  if (!Array.isArray(attachments))
    throw new TaskContextError('media-unsupported', 'Unsupported task attachment')
  let images = 0
  let imageBytes = 0
  let audio = 0
  for (const attachment of attachments) {
    options.signal?.throwIfAborted()
    if (!attachment || (attachment.type !== 'image' && attachment.type !== 'audio'))
      throw new TaskContextError('media-unsupported', 'Unsupported task attachment')
    const { type, mimeType } = attachment
    if (type === 'audio') {
      if (++audio > 1 || !audioMime(mimeType))
        throw new TaskContextError('media-unsupported', 'A task message supports one WAV or MP3 recording')
      assertTranscript(attachment.transcript)
    }
    else if (mimeType !== undefined && !imageMime(mimeType)) {
      throw new TaskContextError('media-unsupported', 'Unsupported task image MIME type')
    }

    let size: number
    if (options.stored) {
      if (typeof attachment.url !== 'string' || attachment.data !== undefined)
        throw new TaskContextError('media-missing', 'Task media must be stored by this chat before it is sent')
      size = (await readScopedMedia(attachment.url, options.sessionId, type, mimeType, options.signal)).bytes.length
    }
    else {
      if (attachment.url !== undefined)
        throw new TaskContextError('media-unsupported', 'Task media must be attached explicitly; external URLs and existing references are not accepted as new attachments')
      if (!imageMime(mimeType) && !audioMime(mimeType))
        throw new TaskContextError('media-unsupported', 'Task media requires its permitted MIME type')
      const bytes = decodeAttachment(attachment.data, type === 'image' ? MAX_IMAGE_BYTES : MAX_CHAT_ASSET_BYTES)
      assertMime(bytes, mimeType)
      size = bytes.length
    }

    if (type === 'image') {
      imageBytes += size
      assertImageLimits(++images, imageBytes)
    }
  }
}

/** Validates and describes only media slots already present on one original user message. */
export function assertTaskUserMedia(message: StoredUser): StoredMedium[] {
  if (message.notice || invocationsOf(message).length)
    throw new TaskContextError('media-unsupported', 'Task media belongs to an ordinary owner message')
  const slots: StoredMedium[] = []
  const transcripts = message.audioTranscripts ?? []
  let audioIndex = 0
  let images = 0
  if (typeof message.content === 'string') {
    if (transcripts.length)
      throw new TaskContextError('voice-transcript', 'Task voice transcript has no matching stored recording')
    return slots
  }
  if (!Array.isArray(message.content))
    throw new TaskContextError('media-unsupported', 'Unsupported stored task input')
  for (const part of message.content) {
    if (part.type === 'text')
      continue
    if (part.type === 'image_url') {
      const { url: ref, detail } = part.image_url
      assetId(ref)
      if (detail !== undefined && detail !== 'auto' && detail !== 'low' && detail !== 'high')
        throw new TaskContextError('media-unsupported', 'Stored task image has invalid detail')
      assertImageLimits(++images, 0)
      slots.push({ type: 'image', ref, detail })
      continue
    }
    if (part.type === 'input_audio') {
      const { data: ref, format } = part.input_audio
      assetId(ref)
      audioFormatMime(format)
      if (audioIndex > 0)
        throw new TaskContextError('media-unsupported', 'A task message supports one WAV or MP3 recording')
      const transcript = transcripts[audioIndex++]
      assertTranscript(transcript)
      slots.push({ type: 'audio', ref, format, transcript })
      continue
    }
    throw new TaskContextError('media-unsupported', 'Unsupported stored task input')
  }
  if (audioIndex !== transcripts.length)
    throw new TaskContextError('voice-transcript', 'Task voice transcript has no matching stored recording')
  return slots
}

/**
 * Keep identical image bytes and details on the provider copy. A voice attachment is
 * always its already committed text transcript, never raw audio or a new ASR request.
 * Reject missing/extra media or an ambiguous source before resolving any asset for it.
 */
export async function projectTaskMedia(conversation: Conversation, options: TaskProjectionMediaOptions): Promise<Conversation> {
  const source = new Map<string, StoredUser | null>()
  for (const message of options.userMessages) {
    if (message.role !== 'user' || !message.id)
      continue
    // Normal history conversion may add the one-message index to the durable ID.
    for (const key of [message.id, `${message.id}-0`])
      source.set(key, source.has(key) ? null : message)
  }

  let changed = false
  const turns: Conversation['turns'] = []
  for (const turn of conversation.turns) {
    options.signal?.throwIfAborted()
    if (turn.type !== 'user') {
      turns.push(turn)
      continue
    }
    const row = source.get(turn.id)
    const actual = turn.content.filter(part => part.type === 'image' || part.type === 'audio' || part.type === 'file')
    const stored = row ? assertTaskUserMedia(row) : []
    if (actual.length !== stored.length)
      throw new TaskContextError('media-mismatch', 'Task media does not match an unambiguous original message in this task')
    if (!actual.length) {
      turns.push(turn)
      continue
    }
    let slot = 0
    let images = 0
    let imageBytes = 0
    const content: typeof turn.content = []
    for (const part of turn.content) {
      if (part.type !== 'image' && part.type !== 'audio' && part.type !== 'file') {
        content.push(part)
        continue
      }
      const original = stored[slot++]
      if (part.type === 'image' && original?.type === 'image' && part.url === original.ref && part.detail === original.detail) {
        if (options.supportsVisionInput !== true)
          throw new TaskContextError('vision-unsupported', 'The selected model must explicitly support task image input')
        const { bytes, mime } = await readScopedMedia(original.ref, options.sessionId, 'image', undefined, options.signal)
        imageBytes += bytes.length
        assertImageLimits(++images, imageBytes)
        content.push({ ...part, url: `data:${mime};base64,${encodeBase64(bytes)}` })
      }
      else if (part.type === 'audio' && original?.type === 'audio' && part.data === original.ref && part.format === original.format) {
        await readScopedMedia(original.ref, options.sessionId, 'audio', audioFormatMime(original.format), options.signal)
        content.push({ type: 'text', text: original.transcript })
      }
      else {
        throw new TaskContextError('media-mismatch', 'Task media does not match the original attachment in this task')
      }
    }
    changed = true
    turns.push({ ...turn, content })
  }
  options.signal?.throwIfAborted()
  return changed ? { ...conversation, turns } : conversation
}
