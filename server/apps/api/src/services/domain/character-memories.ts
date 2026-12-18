import type { Database } from '../../libs/db'
import type { PushedField } from './field-sync'

import { createBadRequestError } from '@proj-airi/backend-shared/http'

import * as v from 'valibot'

import { characterMemories, characterMemoryFields } from '../../schemas/character-memories'
import { createFieldSyncStore } from './field-sync'

/** The document of the memories that belong to no character card. Card ids are nanoids, which never contain `~`. */
export const GENERAL_MEMORY_DOCUMENT_ID = '~general'

/** `/<memory id>`. The client mints a UUID for each memory. */
const MEMORY_KEY_PATTERN = /^\/[\w-]{1,64}$/

/** The longest text of one memory. Aligned with imported fact chunking in `stage-ui` `chat-migration.ts`. */
const MAX_MEMORY_TEXT = 64 * 1024

const memorySchema = v.strictObject({
  description: v.pipe(v.string(), v.maxLength(MAX_MEMORY_TEXT)),
  body: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_MEMORY_TEXT)),
  /** The day when the owner said the fact. An import from another AI app sets it. */
  date: v.optional(v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/))),
  updatedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
})

function assertMemoryFields(fields: PushedField[]) {
  const invalid = fields
    .filter(field => !MEMORY_KEY_PATTERN.test(field.key) || (!('removed' in field) && !v.is(memorySchema, field.value)))
    .map(field => field.key)

  if (invalid.length > 0)
    throw createBadRequestError('Invalid memory', 'INVALID_REQUEST', invalid)
}

/**
 * One document for each card and one for general memories. A memory is a few
 * hundred bytes, so 8 MiB holds tens of thousands of them.
 */
const MEMORY_LIMITS = { maxDocuments: 201, maxBytes: 8 * 1024 * 1024 }

/** A model rewrites a memory when it learns more. Twenty past versions cover a correction. */
const MEMORY_HISTORY_REVISIONS_PER_KEY = 20

/** Matches the retention of a deleted card, so a restored card finds its memories. */
const MEMORY_DELETED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

const MEMORY_HISTORY_MAX_BYTES = 32 * 1024 * 1024

/** Stores the long-term memories that a user synchronizes between devices. */
export function createCharacterMemoryService(db: Database) {
  return createFieldSyncStore(db, { documents: characterMemories, fields: characterMemoryFields }, {
    validate: assertMemoryFields,
    sync: { category: 'character-memory', changeSetKey: 'characterMemories' },
    limits: MEMORY_LIMITS,
    history: {
      revisionsPerKey: MEMORY_HISTORY_REVISIONS_PER_KEY,
      deletedDocumentRetentionMs: MEMORY_DELETED_RETENTION_MS,
      maxHistoryBytes: MEMORY_HISTORY_MAX_BYTES,
    },
  })
}

export type CharacterMemoryService = ReturnType<typeof createCharacterMemoryService>
