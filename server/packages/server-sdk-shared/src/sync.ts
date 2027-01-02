import * as v from 'valibot'

import { AttachmentIdSchema, ImageThumbnailSchema, WireAttachmentSchema } from './chat'
import { MarketSourceSchema } from './market-source'

const NonEmptyStringSchema = v.pipe(v.string(), v.minLength(1))
const IsoTimeSchema = v.pipe(v.string(), v.isoTimestamp())
/** The change cursor of an account. Zero means that the client has read nothing. */
export const SyncCursorSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0))

/** The highest length of the client metadata of one chat, as JSON text. */
export const CHAT_METADATA_MAX_LENGTH = 4 * 1024
/** The highest length of the `extra` content of one message, as JSON text. */
export const MESSAGE_EXTRA_MAX_LENGTH = 64 * 1024
/** A batch write holds at most this many chats. */
export const BATCH_WRITE_MAX_CHATS = 50
/** A batch write holds at most this many messages in all its chats. */
export const BATCH_WRITE_MAX_MESSAGES = 5000

function jsonObjectOfAtMost(maxLength: number, name: string) {
  return v.pipe(
    v.record(v.string(), v.unknown()),
    v.check(value => JSON.stringify(value).length <= maxLength, `${name} is too large`),
  )
}

/**
 * Data of a chat that only the client reads, for example the source of an import.
 * The server stores it and returns it. No server rule reads a key of it.
 */
export const ChatMetadataSchema = jsonObjectOfAtMost(CHAT_METADATA_MAX_LENGTH, 'metadata')

/**
 * The content of a message that plain text cannot hold: the thinking text, tool calls, cards, sticker ids, and citations.
 * The server stores it and returns it, and does not read it.
 */
export const MessageExtraSchema = jsonObjectOfAtMost(MESSAGE_EXTRA_MAX_LENGTH, 'extra')

/** A batch write takes at most this many images for one message. */
export const BATCH_WRITE_MAX_MEDIA = 16

const BatchMediaIdsSchema = v.pipe(
  v.array(AttachmentIdSchema),
  v.maxLength(BATCH_WRITE_MAX_MEDIA),
  v.check(mediaIds => new Set(mediaIds).size === mediaIds.length, 'mediaIds must not contain duplicates'),
)

const BatchMessageIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(64))

/** Removes a message. A message that never arrived, or that is already deleted, changes nothing. */
const BatchDeletedMessageSchema = v.object({
  id: BatchMessageIdSchema,
  deleted: v.literal(true),
})

/** Adds a message, or changes the stored message with the same id. */
const BatchStoredMessageSchema = v.object({
  id: BatchMessageIdSchema,
  role: v.picklist(['user', 'assistant']),
  content: v.string(),
  mediaIds: v.optional(BatchMediaIdsSchema),
  replyToMessageId: v.optional(NonEmptyStringSchema),
  extra: v.optional(MessageExtraSchema),
  /** When the user or the model wrote the message. A time after the server time becomes the server time. */
  createdAt: v.optional(IsoTimeSchema),
})

// The deletion comes first: an object with `deleted` is a deletion, whatever else it holds.
const BatchMessageSchema = v.union([BatchDeletedMessageSchema, BatchStoredMessageSchema])

const BatchChatSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(30)),
  /** `null` removes the title. */
  title: v.optional(v.nullable(v.string())),
  /** Read only when the request creates the chat. */
  createdAt: v.optional(IsoTimeSchema),
  /** The time of the last activity that the user sees. An upload of old messages does not move it. */
  updatedAt: v.optional(IsoTimeSchema),
  /** Read only when the request creates the chat. */
  characterId: v.optional(NonEmptyStringSchema),
  /** `null` removes the pin. */
  pinnedAt: v.optional(v.nullable(IsoTimeSchema)),
  /** `null` takes the chat out of the archive. */
  archivedAt: v.optional(v.nullable(IsoTimeSchema)),
  /** `null` removes the metadata. */
  metadata: v.optional(v.nullable(ChatMetadataSchema)),
  /** Removes the chat. The other fields are not read then, except `id`. */
  deleted: v.optional(v.literal(true)),
  messages: v.optional(v.array(BatchMessageSchema), []),
})

/**
 * Many chat writes in one request: create, rename, pin, archive, delete, and add, edit, or delete messages.
 * Each item carries a client-made id, so a repeated request stores nothing twice.
 * See `server/docs/ai/adr/2026-12-06-account-change-feed.md`.
 */
export const BatchWriteChatsRequestSchema = v.pipe(
  v.object({
    chats: v.pipe(v.array(BatchChatSchema), v.minLength(1), v.maxLength(BATCH_WRITE_MAX_CHATS)),
  }),
  v.check(
    input => input.chats.reduce((count, chat) => count + chat.messages.length, 0) <= BATCH_WRITE_MAX_MESSAGES,
    `A request holds at most ${BATCH_WRITE_MAX_MESSAGES} messages`,
  ),
  v.check(
    input => new Set(input.chats.map(chat => chat.id)).size === input.chats.length,
    'A request names each chat one time',
  ),
)

export type BatchWriteChatsRequest = v.InferOutput<typeof BatchWriteChatsRequestSchema>
export type BatchWriteChatsRequestInput = v.InferInput<typeof BatchWriteChatsRequestSchema>

export const BatchWriteChatsResponseSchema = v.object({
  /** One record for each chat of the request, in the order of the request. */
  records: v.array(v.object({
    id: NonEmptyStringSchema,
    /** The highest `seq` of the chat after the write. */
    maxSeq: v.number(),
  })),
  /** The change cursor of the account after the write. */
  cursor: SyncCursorSchema,
})

export type BatchWriteChatsResponse = v.InferOutput<typeof BatchWriteChatsResponseSchema>

const SyncChatMemberSchema = v.object({
  memberType: v.picklist(['user', 'character', 'bot']),
  userId: v.nullable(v.string()),
  characterId: v.nullable(v.string()),
})

/** A chat in the change feed. A deleted chat has `deletedAt` and keeps its other fields. */
export const SyncChatSchema = v.object({
  id: NonEmptyStringSchema,
  type: v.picklist(['private', 'bot', 'group', 'channel']),
  title: v.nullable(v.string()),
  members: v.array(SyncChatMemberSchema),
  pinnedAt: v.nullable(IsoTimeSchema),
  archivedAt: v.nullable(IsoTimeSchema),
  metadata: v.nullable(v.record(v.string(), v.unknown())),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
  deletedAt: v.nullable(IsoTimeSchema),
})

export type SyncChat = v.InferOutput<typeof SyncChatSchema>

/**
 * A message in the change feed. A client sorts the messages of a chat by `createdAt`, then by `seq`.
 * A deleted message has `deletedAt`, an empty `content`, and no attachments.
 */
export const SyncMessageSchema = v.object({
  id: NonEmptyStringSchema,
  chatId: NonEmptyStringSchema,
  senderId: v.nullable(v.string()),
  role: v.picklist(['system', 'user', 'assistant', 'tool', 'error']),
  content: v.string(),
  attachments: v.array(WireAttachmentSchema),
  replyToMessageId: v.nullable(v.string()),
  extra: v.nullable(v.record(v.string(), v.unknown())),
  /** Given once, when the server first stores the message. An edit keeps it. */
  seq: v.number(),
  /** Milliseconds since the epoch. The time at which the message was written. */
  createdAt: v.number(),
  updatedAt: v.number(),
  deletedAt: v.nullable(v.number()),
})

export type SyncMessage = v.InferOutput<typeof SyncMessageSchema>

/**
 * A field-sync document in the change feed, for example a character card or the memories of one card.
 * It has the shape of the full-list routes. A deleted document has `deletedAt` and no fields.
 */
export const SyncDocumentSchema = v.object({
  id: NonEmptyStringSchema,
  revision: v.number(),
  deletedAt: v.nullable(IsoTimeSchema),
  fields: v.array(v.object({
    key: NonEmptyStringSchema,
    revision: v.number(),
    value: v.unknown(),
  })),
})

export type SyncDocument = v.InferOutput<typeof SyncDocumentSchema>

/**
 * The fields of a voice document. A voice holds the configuration of a speech provider, and no file. A device writes
 * the voice into `modules.speech` of a character card when the character uses it.
 */
export const voiceDocumentFields = {
  /** `VoiceConfigSchema`. */
  voice: '/voice',
  /** The name that the user sees. */
  name: '/name',
  /** The samples to listen to, as a list of `VoiceSampleSchema`. The audio stays where the market keeps it. */
  samples: '/samples',
} as const

/** The value of the `/voice` field. */
export const VoiceConfigSchema = v.object({
  provider: NonEmptyStringSchema,
  voiceId: NonEmptyStringSchema,
  model: v.optional(v.string()),
  pitch: v.optional(v.number()),
  rate: v.optional(v.number()),
})

export type VoiceConfig = v.InferOutput<typeof VoiceConfigSchema>

/** One sample of a voice: a link to the audio and an optional label. */
export const VoiceSampleSchema = v.object({
  url: NonEmptyStringSchema,
  label: v.optional(v.string()),
})

export type VoiceSample = v.InferOutput<typeof VoiceSampleSchema>

/**
 * The field-sync kinds of data, and the key of `SyncChangeSet` that carries the documents of each.
 * A new kind of document is one entry here, two tables, and one store. The feed and the pushes read this map.
 */
export const documentChangeSetKeys = {
  'character-card': 'characterCards',
  'character-memory': 'characterMemories',
  /** One document for each sync group of the device settings, one field for each setting. */
  'setting': 'settings',
  /** One document for each recipe. */
  'recipe': 'recipes',
  /** One document for each saved tool card. */
  'tool-card': 'toolCards',
  /** One document for each voice that the user got from the market. See `voiceDocumentFields`. */
  'voice': 'voices',
} as const

export type DocumentSyncCategory = keyof typeof documentChangeSetKeys
export type DocumentChangeSetKey = typeof documentChangeSetKeys[DocumentSyncCategory]
export const documentSyncCategories = Object.keys(documentChangeSetKeys) as DocumentSyncCategory[]

/**
 * The documents of the `setting` kind. Each is one sync group of the client settings. A secret setting, for example
 * an API key, is a field that the client marks `secret`, and the server stores it sealed.
 */
export const settingDocumentIds = ['preferences', 'characters', 'providers'] as const
export type SettingDocumentId = typeof settingDocumentIds[number]

/** The part of a setting field key: `/<feature>/<name>` or `/<feature>/<name>/<entry>`. */
export const SettingFieldKeyPartSchema = v.pipe(v.string(), v.regex(/^[\w.:~-]{1,128}$/))

/**
 * Where the provider connections of an account live: one secret field for each connection in the `providers`
 * setting document, under `/providers/configured/<connection id>`. The client setting `providers.configured` syncs
 * each of its entries as one field. See `server/docs/ai/adr/2026-12-18-account-documents-and-files.md`.
 */
export const providerConnectionsSetting = {
  documentId: 'providers',
  fieldKeyPrefix: '/providers/configured/',
} as const satisfies { documentId: SettingDocumentId, fieldKeyPrefix: string }

/** The field key of one provider connection. */
export function providerConnectionFieldKey(connectionId: string): string {
  return `${providerConnectionsSetting.fieldKeyPrefix}${connectionId}`
}

/** The value of a provider connection field. `id` is the id that the client gave, the same as the last part of the key. */
export const ProviderConnectionSchema = v.object({
  id: SettingFieldKeyPartSchema,
  definitionId: NonEmptyStringSchema,
  config: v.record(v.string(), v.unknown()),
})

export type ProviderConnection = v.InferOutput<typeof ProviderConnectionSchema>

/** An empty list for each kind of document, to start a change set. The return type fails to compile when a kind is missing. */
export function emptyDocumentChanges(): Record<DocumentChangeSetKey, SyncDocument[]> {
  return { characterCards: [], characterMemories: [], settings: [], recipes: [], toolCards: [], voices: [] }
}

/**
 * The kinds of account files. The bytes stay in object storage, and a device downloads a file when it needs it.
 * `backdrop` is a stage background image, `background` is a chat background.
 */
export const accountFileKinds = ['background', 'backdrop', 'sticker', 'mmd-motion'] as const
export const AccountFileKindSchema = v.picklist(accountFileKinds)
export type AccountFileKind = typeof accountFileKinds[number]

/**
 * A file of the account directory in the change feed, without its bytes. A device reads a download link from
 * `POST /api/v1/files/:id/download`. A deleted file has `deletedAt` and keeps its other fields.
 */
export const SyncFileSchema = v.object({
  id: NonEmptyStringSchema,
  kind: AccountFileKindSchema,
  name: v.string(),
  contentType: NonEmptyStringSchema,
  byteSize: v.number(),
  sha256: NonEmptyStringSchema,
  // The market item that the file came from, or null for a file that the user added. An API from before the field
  // sends none.
  market: v.nullish(MarketSourceSchema),
  revision: v.number(),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
  deletedAt: v.nullable(IsoTimeSchema),
})

export type SyncFile = v.InferOutput<typeof SyncFileSchema>

/**
 * The files of a change set. A file of a kind that this release does not know stays out, so a later kind does not stop
 * the feed of an earlier client. A file of a known kind is still checked in full.
 */
const SyncFilesSchema = v.pipe(
  v.array(v.looseObject({ kind: v.string() })),
  v.filterItems(file => v.is(AccountFileKindSchema, file.kind)),
  v.array(SyncFileSchema),
)

/** The preview image of a display model: its checksum and size, and a ThumbHash to draw before the image loads. */
export const DisplayModelPreviewSchema = v.object({
  sha256: NonEmptyStringSchema,
  byteSize: v.number(),
  thumbnail: v.optional(ImageThumbnailSchema),
})

export type DisplayModelPreview = v.InferOutput<typeof DisplayModelPreviewSchema>

/**
 * An imported display model of the account directory in the change feed, without its bytes. A deleted model has
 * `deletedAt` and keeps its other fields.
 */
export const SyncDisplayModelSchema = v.object({
  id: NonEmptyStringSchema,
  format: v.picklist(['live2d-zip', 'vrm']),
  name: v.string(),
  originalFilename: v.string(),
  byteSize: v.number(),
  sha256: NonEmptyStringSchema,
  // The preview image in object storage, or null until a device that has the model sends one. A device signs a download
  // with `POST /api/v1/display-models/:id/preview/download`. An API from before the field sends none.
  preview: v.nullish(DisplayModelPreviewSchema),
  // The market item that the model came from, with the market cover, or null for a model that the user imported. An
  // API from before the field sends none.
  market: v.nullish(v.object({ ...MarketSourceSchema.entries, coverUrl: v.nullable(v.string()) })),
  revision: v.number(),
  createdAt: IsoTimeSchema,
  updatedAt: IsoTimeSchema,
  deletedAt: v.nullable(IsoTimeSchema),
})

export type SyncDisplayModel = v.InferOutput<typeof SyncDisplayModelSchema>

/** The kinds of data that the change feed can return. Later phases add kinds. */
export const syncCategories = ['chat', 'message', ...documentSyncCategories, 'file', 'display-model'] as const
export const SyncCategorySchema = v.picklist(syncCategories)
export type SyncCategory = 'chat' | 'message' | DocumentSyncCategory | 'file' | 'display-model'

const optionalDocuments = v.optional(v.array(SyncDocumentSchema))

/** The changed items of one page of the feed, or of one pushed event. */
export const SyncChangeSetSchema = v.object({
  chats: v.optional(v.array(SyncChatSchema), []),
  messages: v.optional(v.array(SyncMessageSchema), []),
  // No default, so a change set of an API from before a kind of document still parses, and a reader uses `?? []`.
  ...Object.fromEntries(Object.values(documentChangeSetKeys).map(key => [key, optionalDocuments])) as Record<DocumentChangeSetKey, typeof optionalDocuments>,
  files: v.optional(SyncFilesSchema),
  displayModels: v.optional(v.array(SyncDisplayModelSchema)),
})

export type SyncChangeSet = v.InferOutput<typeof SyncChangeSetSchema>

/** The answer of `GET /api/v1/sync/changes`. */
export const SyncChangesResponseSchema = v.object({
  /** The cursor to send with the next request. */
  cursor: SyncCursorSchema,
  /** `true` when the account has more changes after `cursor`. */
  hasMore: v.boolean(),
  changes: SyncChangeSetSchema,
})

export type SyncChangesResponse = v.InferOutput<typeof SyncChangesResponseSchema>

/**
 * The `sync:changes` event. The server sends it after each write of the account.
 *
 * A client applies `changes` when `fromCursor` is not higher than its own cursor, and then moves its cursor to `cursor`.
 * With a higher `fromCursor` the client missed an event, and reads the feed. An event without `changes` also makes the
 * client read the feed: the server leaves the content out of a large event.
 */
export const SyncChangesEventSchema = v.object({
  /** The cursor of the account before the write. */
  fromCursor: SyncCursorSchema,
  /** The cursor of the account after the write. */
  cursor: SyncCursorSchema,
  changes: v.optional(SyncChangeSetSchema),
})

export type SyncChangesEvent = v.InferOutput<typeof SyncChangesEventSchema>
