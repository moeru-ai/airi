import type { Database } from '../../libs/db'
import type { Transaction } from './account-changes'
import type { PushedField } from './field-sync'

import { createBadRequestError, createConflictError } from '@proj-airi/backend-shared/http'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import * as v from 'valibot'

import { characterMemories, characterMemoryErasures, characterMemoryFields, characterMemoryMerges, characterMemoryPauses } from '../../schemas/character-memories'
import { createFieldSyncStore } from './field-sync'

/** The document of the memories that belong to no character card. Card ids are nanoids, which never contain `~`. */
export const GENERAL_MEMORY_DOCUMENT_ID = '~general'

/** `/<memory id>`. The client mints a UUID for each memory. */
const MEMORY_KEY_PATTERN = /^\/[\w-]{1,64}$/

const memoryIds = v.pipe(v.array(v.pipe(v.string(), v.regex(/^[\w-]{1,64}$/))), v.minLength(1), v.maxLength(1000), v.check(ids => new Set(ids).size === ids.length))
const erasureRequest = v.strictObject({ ids: memoryIds })

function parseErasedKeys(body: unknown) {
  const result = v.safeParse(erasureRequest, body)
  if (!result.success)
    throw createBadRequestError('Invalid memory IDs', 'INVALID_REQUEST')
  return result.output.ids.map(id => `/${id}`)
}

/** The longest text of one memory. Aligned with imported fact chunking in `stage-ui` `chat-migration.ts`. */
const MAX_MEMORY_TEXT = 64 * 1024

const memorySchema = v.strictObject({
  description: v.pipe(v.string(), v.maxLength(MAX_MEMORY_TEXT)),
  body: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_MEMORY_TEXT)),
  /** The day when the owner said the fact. An import from another AI app sets it. */
  date: v.optional(v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/))),
  updatedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
  disabled: v.optional(v.boolean()),
  mergedIds: v.optional(memoryIds),
})

function assertMemoryFields(fields: PushedField[]) {
  const seen = new Set<string>()
  const invalid = fields
    .filter((field) => {
      if (!MEMORY_KEY_PATTERN.test(field.key) || seen.has(field.key))
        return true
      seen.add(field.key)
      if ('removed' in field)
        return false
      return !v.is(memorySchema, field.value) || field.value.mergedIds?.includes(field.key.slice(1))
    })
    .map(field => field.key)

  if (invalid.length > 0)
    throw createBadRequestError('Invalid memory', 'INVALID_REQUEST', invalid)
}

function mergeConflict(key: string): never {
  throw createConflictError('Reload the memories before retrying this merge', { key })
}

/** Each accepted target claims its whole group. A conflict on the target cannot commit its source removals. */
async function recordMerges(tx: Transaction, ownerId: string, documentId: string, pushed: PushedField[], accepted: ReadonlySet<string>) {
  const claims = new Map<string, string>()
  const paused = new Set<string>()
  const moved = new Set<string>()
  const mergedTargets = new Set<string>()
  const removals = new Set<string>()
  for (const field of pushed) {
    if ('removed' in field) {
      if (accepted.has(field.key))
        removals.add(field.key)
      continue
    }
    const { disabled, mergedIds } = v.parse(memorySchema, field.value)
    if (!accepted.has(field.key)) {
      if (mergedIds?.some(id => accepted.has(`/${id}`)))
        mergeConflict(field.key)
      continue
    }
    if (disabled) {
      paused.add(field.key)
    }
    else if (field.baseRevision === 0) {
      if (mergedIds)
        mergedTargets.add(field.key)
      else
        moved.add(field.key)
    }
    for (const key of [field.key, ...(mergedIds?.map(id => `/${id}`) ?? [])]) {
      if (claims.has(key))
        mergeConflict(key)
      claims.set(key, field.key)
    }
  }
  if (!claims.size)
    return

  // Also read members missing from a stale edit. Only the surviving ID can represent the group on another card.
  const groups = tx.select({ key: characterMemoryMerges.groupKey })
    .from(characterMemoryMerges)
    .where(and(eq(characterMemoryMerges.ownerId, ownerId), sql`${characterMemoryMerges.key} = any(${sql.param([...claims.keys()])}::text[])`))
  const existing = await tx.select()
    .from(characterMemoryMerges)
    .where(and(eq(characterMemoryMerges.ownerId, ownerId), inArray(characterMemoryMerges.groupKey, groups)))
  const previous = new Map(existing.map(row => [row.key, row.groupKey]))
  for (const { key, groupKey } of existing) {
    if (claims.get(key) !== claims.get(groupKey) || (key !== groupKey && claims.get(key) === key))
      mergeConflict(key)
  }

  const sources = new Map<string, string>()
  for (const [key, target] of claims) {
    const prior = previous.get(key)
    if (key !== target && (!prior || prior === key)) {
      sources.set(key, target)
      mergedTargets.add(target)
    }
  }
  // A move starts at revision zero. Only an edit of the current version can resume a paused memory.
  if (mergedTargets.size || moved.size)
    await checkMergeSources(tx, ownerId, documentId, sources, removals, paused, mergedTargets, moved)
  // Only accepted values change pause state. A removal alone leaves the marker for the next upload batch.
  const cleared = [...claims.keys()].filter(key => !paused.has(key))
  if (cleared.length) {
    await tx.delete(characterMemoryPauses).where(and(
      eq(characterMemoryPauses.ownerId, ownerId),
      sql`${characterMemoryPauses.key} = any(${sql.param(cleared)}::text[])`,
    ))
  }
  if (paused.size)
    await tx.insert(characterMemoryPauses).values([...paused].map(key => ({ ownerId, key }))).onConflictDoNothing()

  const changed = [...claims].filter(([key, target]) => previous.get(key) !== target && mergedTargets.has(target))
  for (let start = 0; start < changed.length; start += 5000) {
    await tx.insert(characterMemoryMerges)
      .values(changed.slice(start, start + 5000).map(([key, groupKey]) => ({ ownerId, key, groupKey })))
      .onConflictDoUpdate({ target: [characterMemoryMerges.ownerId, characterMemoryMerges.key], set: { groupKey: sql`excluded.group_key` } })
  }
}

/** The account lock covers this check and the write. A source can already be gone after a previous upload batch. */
async function checkMergeSources(tx: Transaction, ownerId: string, documentId: string, sources: Map<string, string>, removals: Set<string>, paused: Set<string>, targets: Set<string>, moved: Set<string>) {
  const keys = [...sources.keys(), ...targets, ...moved]
  const match = and(eq(characterMemoryFields.ownerId, ownerId), sql`${characterMemoryFields.key} = any(${sql.param(keys)}::text[])`)
  const current = await tx.selectDistinctOn([characterMemoryFields.documentId, characterMemoryFields.key])
    .from(characterMemoryFields)
    .where(match)
    .orderBy(characterMemoryFields.documentId, characterMemoryFields.key, desc(characterMemoryFields.revision))
  for (const row of current) {
    if (row.value === null)
      continue
    if (sources.has(row.key) && (row.documentId !== documentId || !removals.has(row.key)))
      mergeConflict(row.key)
    if (!paused.has(sources.get(row.key) ?? row.key) && v.parse(memorySchema, row.value).disabled)
      mergeConflict(row.key)
  }

  // A plain move needs only the live copies. Old snapshots cannot block a restore after the card was removed.
  if (!targets.size)
    return

  // The account lock orders these markers across replicas. Snapshot retention and process clocks cannot reorder them.
  const priorPauses = await tx.select({ key: characterMemoryPauses.key })
    .from(characterMemoryPauses)
    .where(and(
      eq(characterMemoryPauses.ownerId, ownerId),
      sql`${characterMemoryPauses.key} = any(${sql.param([...sources.keys(), ...targets])}::text[])`,
    ))
  for (const { key } of priorPauses) {
    if (!paused.has(sources.get(key) ?? key))
      mergeConflict(key)
  }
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
    erasures: {
      table: characterMemoryErasures,
      pauses: characterMemoryPauses,
      merges: characterMemoryMerges,
      recordMerges,
      mergedKeys: value => v.parse(memorySchema, value).mergedIds?.map(id => `/${id}`),
      parseKeys: parseErasedKeys,
      idOf: key => key.slice(1),
      requiresLifecycle: fields => fields.some(field => !('removed' in field) && v.is(memorySchema, field.value) && (field.value.disabled || field.value.mergedIds)),
    },
    sync: { category: 'character-memory' },
    limits: MEMORY_LIMITS,
    history: {
      revisionsPerKey: MEMORY_HISTORY_REVISIONS_PER_KEY,
      deletedDocumentRetentionMs: MEMORY_DELETED_RETENTION_MS,
      maxHistoryBytes: MEMORY_HISTORY_MAX_BYTES,
    },
  })
}

export type CharacterMemoryService = ReturnType<typeof createCharacterMemoryService>
