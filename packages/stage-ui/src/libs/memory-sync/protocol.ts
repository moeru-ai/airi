import * as v from 'valibot'

/**
 * The server checks this capability on the document routes and the account change feed.
 * Version 3 preserves IDs across conflicts and sends the source IDs of merged memories.
 */
export const MEMORY_PROTOCOL_VERSION = '3'
export const MEMORY_PROTOCOL_HEADERS = { 'X-AIRI-Memory-Protocol': MEMORY_PROTOCOL_VERSION } as const

/** Card IDs never contain `~`. */
export const GENERAL_MEMORY_DOCUMENT_ID = '~general'

export const memoryIdSchema = v.pipe(v.string(), v.regex(/^[\w-]{1,64}$/))
export const MAX_MERGED_IDS = 1000

/** Whitelist the fields that can leave this device. The document and field key carry the card and memory IDs. */
export const memoryValueSchema = v.object({
  description: v.string(),
  body: v.string(),
  date: v.optional(v.string()),
  disabled: v.optional(v.boolean()),
  mergedIds: v.optional(v.pipe(v.array(memoryIdSchema), v.minLength(1), v.maxLength(MAX_MERGED_IDS), v.check(ids => new Set(ids).size === ids.length))),
  updatedAt: v.number(),
})
