import type { DocumentSyncCategory, SyncChangesEvent, SyncDocument } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../../libs/db'
import type { RecordedChanges } from '../account-changes'
import type { PushedField } from './request'
import type { FieldSyncErasedKeys, FieldSyncMergedKeys, FieldSyncTables } from './tables'

import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'

import { createBadRequestError, createConflictError, createPayloadTooLargeError } from '@proj-airi/backend-shared/http'
import { documentChangeSetKeys } from '@proj-airi/server-sdk-shared'
import { and, desc, eq, getTableName, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'

import * as v from 'valibot'

import { accountChanges } from '../../../schemas/account-changes'
import { MEMORY_ERASURES_ENTITY_ID, recordChanges } from '../account-changes'

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

/** What one account can store in the tables of a feature. */
export interface FieldSyncLimits {
  /** The most documents that are not deleted. A deletion marker does not count. */
  maxDocuments: number
  /** The most bytes of field values, as JSON text. Only the current value of each field counts. */
  maxBytes: number
}

/**
 * How long a feature keeps the history that `history` and `snapshot` read.
 * The store prunes history after every accepted write, so a feature needs no
 * background job for it.
 */
export interface FieldSyncHistoryOptions {
  /**
   * Revisions to keep for one field key, counting its current value. Older
   * revisions collapse into one row, so `snapshot` can still find the value
   * that the field had at the oldest kept revision.
   */
  revisionsPerKey: number
  /** Milliseconds a deleted document's field rows survive before the store removes them. */
  deletedDocumentRetentionMs: number
  /**
   * Total bytes of field rows, current and past, that one account may store.
   * Past the limit, the store removes the oldest rows first. The current
   * value of a field never counts as removable.
   */
  maxHistoryBytes: number
}

/**
 * Seals and opens the value of a secret field, for example an API key. The store keeps the sealed text as the JSON
 * value of the row, and returns the open value only to the owner of the document.
 */
export interface FieldSyncSecrets {
  seal: (ownerId: string, documentId: string, key: string, value: unknown) => string
  open: (ownerId: string, documentId: string, key: string, sealed: string) => unknown
}

export interface FieldSyncStoreOptions {
  /** Only features with a stable field key across all documents of the owner can opt into permanent erasure. */
  erasures?: {
    table: FieldSyncErasedKeys
    merges: FieldSyncMergedKeys
    mergedKeys: (value: unknown) => string[] | undefined
    recordMerges: (tx: Transaction, ownerId: string, documentId: string, pushed: PushedField[], accepted: ReadonlySet<string>) => Promise<void>
    parseKeys: (body: unknown) => string[]
    idOf: (key: string) => string
    requiresLifecycle: (pushed: PushedField[]) => boolean
  }
  /**
   * Checks the fields of a push before the store writes them. Throw an
   * `ApiError` to reject the push. The store does not read field values, so
   * the feature owns every rule about their content.
   */
  validate?: (fields: PushedField[], documentId: string) => void
  /**
   * Rejects a push with 413 when it makes the account exceed a limit. A push
   * that keeps the account at or below its earlier usage always passes, so an
   * account over its limit can still delete and shrink.
   *
   * The store checks inside the write transaction under a lock for the
   * account. Two requests cannot both pass on the last free slot.
   */
  limits?: FieldSyncLimits
  /** Keeps the history that `history` and `snapshot` read. Omit it to keep no history beyond the current value. */
  history?: FieldSyncHistoryOptions
  /**
   * Records each accepted write in the change feed of the account, under this category, and sends the stored
   * document to the devices of the account. See `server/docs/ai/adr/2026-12-06-account-change-feed.md`.
   */
  sync?: {
    /** `documentChangeSetKeys` names the key of `SyncChangeSet` that carries the documents of the category. */
    category: DocumentSyncCategory
  }
  /**
   * Accepts fields that the client marks `secret`. Without it, the store refuses such a field with 400.
   * A pushed event of a document with a secret field carries no content, so a secret never travels over the socket.
   */
  secrets?: FieldSyncSecrets
  /**
   * Runs before a request of an account reads or writes the tables, outside any transaction. A feature uses it to
   * move older data of the account into its documents. It must change nothing on a second call.
   */
  prepare?: (ownerId: string) => Promise<void>
}

/**
 * The event that a committed write of a synced feature sends to the devices of its account. An event without
 * `changes` makes each device read the feed, for example for a document with a secret field.
 */
export interface FieldSyncPush {
  userId: string
  event: SyncChangesEvent
}

/** A stored field row: a sealed row holds the sealed text of a secret as its JSON value. */
interface StoredFieldRow {
  key: string
  value: unknown
  secret: boolean
}

const SealedValueSchema = v.string()

/** One past change to a document, the keys it set and the keys it removed. */
export interface FieldSyncHistoryEntry {
  revision: number
  at: string
  changed: string[]
  removed: string[]
}

/** The content of a document at a past revision. */
export interface FieldSyncSnapshot {
  revision: number
  at: string
  fields: Array<{ key: string, value: unknown }>
}

/**
 * Stores the documents of one feature that a user edits on many devices.
 *
 * A document is a set of independent fields. Devices that change different
 * fields of one document do not conflict. A device that changes a field from
 * an old revision receives a conflict for that field only.
 *
 * A field table only appends rows. Each row is the value that a field had at
 * one revision, and a `null` value means that the revision removed the
 * field. The current value of a field is its row with the highest revision.
 * A deleted field never takes part in a conflict check, the same as a field
 * that never existed, so its removal always keeps `baseRevision` at zero.
 *
 * The store owns the locking, the revisions, the deletion markers, and the
 * history. The feature owns its tables, its routes, and every rule about the
 * content.
 */
export function createFieldSyncStore(db: Database, tables: FieldSyncTables, options: FieldSyncStoreOptions = {}) {
  const { documents, fields } = tables

  const pushListeners = new Set<(push: FieldSyncPush) => void>()

  /** The value of a row as the owner wrote it. A removed field stays `null`. */
  function openValue(ownerId: string, documentId: string, row: StoredFieldRow): unknown {
    if (!row.secret || row.value === null)
      return row.value
    if (!options.secrets)
      throw new Error(`The field ${row.key} of ${getTableName(fields)} is sealed, and the store has no secrets.`)
    return options.secrets.open(ownerId, documentId, row.key, v.parse(SealedValueSchema, row.value))
  }

  /** The stored value and the secret mark of a pushed field. */
  function storedValueOf(ownerId: string, documentId: string, field: { key: string, value: unknown, secret?: boolean }) {
    if (!field.secret)
      return { value: field.value, secret: false }
    return { value: options.secrets!.seal(ownerId, documentId, field.key, field.value), secret: true }
  }

  function validatePush(pushed: PushedField[], documentId: string) {
    if (!options.secrets) {
      const sealed = pushed.filter(field => 'secret' in field && field.secret).map(field => field.key)
      if (sealed.length > 0)
        throw createBadRequestError('This kind of document takes no secret fields', 'INVALID_REQUEST', sealed)
    }
    options.validate?.(pushed, documentId)
  }

  function toWireDocument(document: typeof documents.$inferSelect, rows: Array<{ key: string, revision: number, value: unknown }>): SyncDocument {
    return {
      id: document.documentId,
      revision: document.revision,
      deletedAt: document.deletedAt?.toISOString() ?? null,
      fields: rows.map(row => ({ key: row.key, revision: row.revision, value: row.value })),
    }
  }

  /** Every query filters by the owner, so a user cannot reach the documents of another user. */
  function documentFilter(ownerId: string, documentId: string) {
    return and(eq(documents.ownerId, ownerId), eq(documents.documentId, documentId))
  }

  function fieldsFilter(ownerId: string, documentId: string) {
    return and(eq(fields.ownerId, ownerId), eq(fields.documentId, documentId))
  }

  /**
   * Revisions belong to a document, but the pause check follows a memory across cards.
   * Under the account lock, advance past every retained timestamp for these keys, even if an API clock ran ahead.
   * One millisecond is the smallest step that survives a Date round trip.
   */
  async function nextMemoryWriteTime(tx: Transaction, ownerId: string, pushed: PushedField[]) {
    const keys = pushed.map(field => field.key)
    const [row] = await tx.select({
      next: sql`greatest(clock_timestamp() at time zone 'UTC', max(${fields.updatedAt}) + interval '1 millisecond')`.mapWith(fields.updatedAt),
    }).from(fields).where(and(eq(fields.ownerId, ownerId), sql`${fields.key} = any(${sql.param(keys)}::text[])`))
    return row.next
  }

  /** The current row of every key of a document, including a key that is currently removed. */
  function currentFieldsOfDocument(tx: Transaction, ownerId: string, documentId: string) {
    return tx.selectDistinctOn([fields.key])
      .from(fields)
      .where(fieldsFilter(ownerId, documentId))
      .orderBy(fields.key, desc(fields.revision))
  }

  /** The current row of every key of every document of an account, including a currently removed key. */
  function currentFieldsOfOwner(tx: Transaction, ownerId: string) {
    return tx.selectDistinctOn([fields.documentId, fields.key])
      .from(fields)
      .where(eq(fields.ownerId, ownerId))
      .orderBy(fields.documentId, fields.key, desc(fields.revision))
  }

  /** Gives the document the next change number of the account, inside the transaction of the write. */
  async function recordDocumentChange(tx: Transaction, ownerId: string, documentId: string): Promise<RecordedChanges | undefined> {
    if (!options.sync)
      return undefined
    return recordChanges(tx, ownerId, [{ category: options.sync.category, entityId: documentId }])
  }

  /**
   * Sends a committed write to the devices of the account. A lost event loses no data: the devices read the feed.
   * For secret fields and protected memories, send only the cursor. The feed checks client support before returning memory content.
   */
  function emitPush(ownerId: string, recorded: RecordedChanges | undefined, document: SyncDocument, hasSecret: boolean) {
    if (!options.sync || !recorded || recorded.cursor === recorded.fromCursor)
      return
    const push: FieldSyncPush = {
      userId: ownerId,
      event: hasSecret
        ? { fromCursor: recorded.fromCursor, cursor: recorded.cursor }
        : {
            fromCursor: recorded.fromCursor,
            cursor: recorded.cursor,
            changes: { chats: [], messages: [], [documentChangeSetKeys[options.sync.category]]: [document] },
          },
    }
    for (const listener of pushListeners)
      listener(push)
  }

  function jsonByteLength(value: unknown) {
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  }

  /**
   * Serializes the pushes of one account, so the limit check and the writes
   * form one step. The lock lasts until the transaction ends.
   */
  async function lockAccount(tx: Transaction, ownerId: string) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${getTableName(documents)}:${ownerId}`}, 0))`)
  }

  /** An erasure and a push take the same lock. A later push cannot recreate an erased field under a different card. */
  async function rejectErasedKeys(tx: Transaction, { table, mergedKeys }: NonNullable<FieldSyncStoreOptions['erasures']>, ownerId: string, pushed: PushedField[]) {
    const keys = new Set<string>()
    for (const field of pushed) {
      if ('removed' in field)
        continue
      keys.add(field.key)
      mergedKeys(field.value)?.forEach(key => keys.add(key))
    }
    if (keys.size === 0)
      return
    // One array parameter keeps a batch of large merges below the PostgreSQL parameter limit.
    const [blocked] = await tx.select({ key: table.key }).from(table).where(and(eq(table.ownerId, ownerId), sql`${table.key} = any(${sql.param([...keys])}::text[])`)).limit(1)
    if (blocked)
      throw createConflictError('Reload erased keys before retrying this write', { key: blocked.key })
  }

  /** The empty key reserves the account for lifecycle-aware clients even after a disabled field returns to use. */
  const lifecycleMarker = ''

  async function requiresLifecycle(reader: Database | Transaction, ownerId: string) {
    if (!options.erasures)
      return false
    const { table } = options.erasures
    const [marker] = await reader.select({ key: table.key }).from(table).where(eq(table.ownerId, ownerId)).limit(1)
    return !!marker
  }

  function requireUpgrade(): never {
    throw createConflictError('Update the client to sync memory changes', { code: 'MEMORY_PROTOCOL_REQUIRED' })
  }

  function createErasureStore({ table, merges, parseKeys, idOf }: NonNullable<FieldSyncStoreOptions['erasures']>) {
    return {
      async checkLegacyRead(ownerId: string) {
        if (await requiresLifecycle(db, ownerId))
          requireUpgrade()
      },

      async list(ownerId: string) {
        const rows = await db.select({ key: table.key }).from(table).where(and(eq(table.ownerId, ownerId), ne(table.key, lifecycleMarker))).orderBy(table.key)
        return rows.map(row => idOf(row.key))
      },

      /** The marker survives pruning, even if the owner erased the field before its first upload. */
      async erase(ownerId: string, body: unknown) {
        const selected = parseKeys(body)
        const recorded = await db.transaction(async (tx) => {
          await lockAccount(tx, ownerId)
          const groups = tx.select({ key: merges.groupKey }).from(merges).where(and(eq(merges.ownerId, ownerId), inArray(merges.key, selected)))
          const members = await tx.delete(merges).where(and(eq(merges.ownerId, ownerId), inArray(merges.groupKey, groups))).returning({ key: merges.key })
          const keys = [...new Set([...selected, ...members.map(member => member.key)])]
          const affected = new Set<string>()
          let added = false
          // A chain of merges can exceed one request. Bound the number of parameters in each statement.
          for (let start = 0; start < keys.length; start += 5000) {
            const batch = keys.slice(start, start + 5000)
            const markers = await tx.insert(table).values(batch.map(key => ({ ownerId, key }))).onConflictDoNothing().returning({ key: table.key })
            if (!markers.length)
              continue
            added = true

            // A move can leave history in several documents. Each affected document gets one new revision.
            const removed = await tx.delete(fields).where(and(eq(fields.ownerId, ownerId), inArray(fields.key, batch))).returning({ documentId: fields.documentId })
            for (const { documentId } of removed)
              affected.add(documentId)
          }
          if (!added)
            return

          const now = new Date()
          const current = affected.size ? await currentFieldsOfOwner(tx, ownerId) : []
          const live = new Set(current.filter(row => row.value !== null).map(row => row.documentId))
          for (const documentId of affected) {
            await tx.update(documents).set({
              revision: sql`${documents.revision} + 1`,
              updatedAt: now,
              deletedAt: live.has(documentId) ? undefined : sql`coalesce(${documents.deletedAt}, ${sql.param(now, documents.deletedAt)})`,
            }).where(documentFilter(ownerId, documentId))
          }
          const category = options.sync?.category
          if (category)
            return recordChanges(tx, ownerId, [MEMORY_ERASURES_ENTITY_ID, ...affected].map(entityId => ({ category, entityId })))
        })

        // A cursor-only notice makes every device reload the affected documents without repeating the erased content.
        if (recorded) {
          for (const listener of pushListeners)
            listener({ userId: ownerId, event: recorded })
        }
      },
    }
  }

  async function measureUsage(tx: Transaction, ownerId: string) {
    const [live] = await tx.select({ count: sql<number>`count(*)::int` }).from(documents).where(and(eq(documents.ownerId, ownerId), isNull(documents.deletedAt)))
    const current = await currentFieldsOfOwner(tx, ownerId)
    const bytes = current.reduce((sum, row) => row.value === null ? sum : sum + jsonByteLength(row.value), 0)
    return { documents: live.count, bytes }
  }

  /**
   * Serializes all writers of one document. Every write path takes this lock
   * before it reads a revision, so two devices cannot accept the same base revision.
   */
  async function lockDocument(tx: Transaction, ownerId: string, documentId: string) {
    const [document] = await tx.select().from(documents).where(documentFilter(ownerId, documentId)).for('update')
    return document
  }

  /**
   * Collapses the rows of a document that a revision cutoff makes old. Each
   * key keeps only its latest row at or below the cutoff. A removal row stays
   * too: it is the only record that the key went, and a reader that lists the
   * removals, for example the provider routes of older clients, needs it.
   */
  async function compactFieldHistory(tx: Transaction, ownerId: string, documentId: string, cutoff: number) {
    if (cutoff <= 0)
      return

    // Pick the latest row of each key, a removal too. Without the removal row, the key would look like it never
    // existed, and an older value below it could become current again.
    const baseline = await tx.selectDistinctOn([fields.key], { key: fields.key, revision: fields.revision })
      .from(fields)
      .where(and(fieldsFilter(ownerId, documentId), lte(fields.revision, cutoff)))
      .orderBy(fields.key, desc(fields.revision))
    const keptRevisionByKey = new Map(baseline.map(row => [row.key, row.revision]))

    const old = await tx.select({ key: fields.key, revision: fields.revision })
      .from(fields)
      .where(and(fieldsFilter(ownerId, documentId), lte(fields.revision, cutoff)))
    const stale = old.filter(row => keptRevisionByKey.get(row.key) !== row.revision)
    if (stale.length === 0)
      return

    await tx.delete(fields).where(and(
      fieldsFilter(ownerId, documentId),
      lte(fields.revision, cutoff),
      or(...stale.map(row => and(eq(fields.key, row.key), eq(fields.revision, row.revision)))),
    ))
  }

  /** Removes the field rows of a document that stayed deleted past the retention window. */
  async function purgeDeletedDocuments(tx: Transaction, ownerId: string, retentionMs: number) {
    const cutoff = new Date(Date.now() - retentionMs)
    const stale = await tx.select({ documentId: documents.documentId }).from(documents).where(and(eq(documents.ownerId, ownerId), isNotNull(documents.deletedAt), lt(documents.deletedAt, cutoff)))
    if (stale.length === 0)
      return

    await tx.delete(fields).where(and(eq(fields.ownerId, ownerId), inArray(fields.documentId, stale.map(row => row.documentId))))
  }

  /**
   * Removes the oldest history rows of an account until its stored bytes fit
   * the limit. A row that is the current value of its field never counts as
   * removable, so a push never fails because its own account carries too
   * much history.
   */
  async function enforceHistoryByteCap(tx: Transaction, ownerId: string, maxBytes: number) {
    const [{ bytes: totalBytes }] = await tx.select({ bytes: sql<number>`coalesce(sum(octet_length(${fields.value}::text)), 0)::int` })
      .from(fields)
      .where(eq(fields.ownerId, ownerId))
    if (totalBytes <= maxBytes)
      return

    const current = await currentFieldsOfOwner(tx, ownerId)
    const protectedKeys = new Set(current.map(row => `${row.documentId}\u0000${row.key}\u0000${row.revision}`))

    const candidates = await tx.select({
      documentId: fields.documentId,
      key: fields.key,
      revision: fields.revision,
      bytes: sql<number>`octet_length(${fields.value}::text)::int`,
    }).from(fields).where(eq(fields.ownerId, ownerId)).orderBy(fields.revision)

    let remaining = totalBytes
    const toDelete: Array<{ documentId: string, key: string, revision: number }> = []
    for (const row of candidates) {
      if (remaining <= maxBytes)
        break
      if (protectedKeys.has(`${row.documentId}\u0000${row.key}\u0000${row.revision}`))
        continue
      toDelete.push(row)
      remaining -= row.bytes
    }
    if (toDelete.length === 0)
      return

    await tx.delete(fields).where(and(
      eq(fields.ownerId, ownerId),
      or(...toDelete.map(row => and(eq(fields.documentId, row.documentId), eq(fields.key, row.key), eq(fields.revision, row.revision)))),
    ))
  }

  async function pruneHistory(tx: Transaction, ownerId: string, documentId: string, revision: number) {
    const { history } = options
    if (!history)
      return

    await compactFieldHistory(tx, ownerId, documentId, revision - history.revisionsPerKey)
    await purgeDeletedDocuments(tx, ownerId, history.deletedDocumentRetentionMs)
    await enforceHistoryByteCap(tx, ownerId, history.maxHistoryBytes)
  }

  /**
   * The caller's transaction holds the account lock across the erasure check and the memory write.
   * If a device writes an erased ID to any document, the store rejects the whole push.
   */
  async function writeFields(tx: Transaction, ownerId: string, documentId: string, pushed: PushedField[], legacyClient = false) {
    const { limits } = options
    if (limits || options.erasures)
      await lockAccount(tx, ownerId)
    let restricted = false
    if (options.erasures) {
      restricted = options.erasures.requiresLifecycle(pushed) || await requiresLifecycle(tx, ownerId)
      if (legacyClient && restricted)
        requireUpgrade()
      await rejectErasedKeys(tx, options.erasures, ownerId, pushed)
    }
    const usageBefore = limits && await measureUsage(tx, ownerId)

    await tx.insert(documents).values({ ownerId, documentId }).onConflictDoNothing()
    const document = (await lockDocument(tx, ownerId, documentId))!

    const stored = await currentFieldsOfDocument(tx, ownerId, documentId)
    const current = new Map(stored.filter(row => row.value !== null).map(row => [row.key, { key: row.key, revision: row.revision, value: openValue(ownerId, documentId, row) }]))
    const secretKeys = new Set(stored.filter(row => row.value !== null && row.secret).map(row => row.key))
    const revision = document.revision + 1
    const now = options.erasures ? await nextMemoryWriteTime(tx, ownerId, pushed) : new Date()
    const conflicts: string[] = []
    const toInsert = new Map<string, typeof fields.$inferInsert>()

    for (const field of pushed) {
      const row = current.get(field.key)
      const isRemoval = 'removed' in field
      const marked = Boolean(field.secret)
      const secret = !isRemoval && marked

      // A retried push, or two devices that made the same change, need no write. A value that becomes a secret is a change.
      const hasSameContent = isRemoval
        ? !row
        : !!row && isDeepStrictEqual(row.value, field.value) && secretKeys.has(field.key) === secret
      if (hasSameContent)
        continue

      if ((row?.revision ?? 0) !== field.baseRevision) {
        conflicts.push(field.key)
        continue
      }

      // A sealed field changes only through a push that marks it secret. A client that does not know the field is a
      // credential, for example an older one, can neither remove it nor store it open. It gets a conflict.
      if (secretKeys.has(field.key) && !marked) {
        conflicts.push(field.key)
        continue
      }

      if (isRemoval) {
        toInsert.set(field.key, { ownerId, documentId, key: field.key, value: null, secret: false, revision, updatedAt: now })
        current.delete(field.key)
        secretKeys.delete(field.key)
        continue
      }

      toInsert.set(field.key, { ownerId, documentId, key: field.key, ...storedValueOf(ownerId, documentId, field), revision, updatedAt: now })
      current.set(field.key, { key: field.key, revision, value: field.value })
      if (secret)
        secretKeys.add(field.key)
      else
        secretKeys.delete(field.key)
    }

    if (toInsert.size === 0) {
      // The insert above created an empty document. A document without
      // fields is not valid for other devices, so remove it again.
      if (document.revision === 0)
        await tx.delete(documents).where(documentFilter(ownerId, documentId))
      return { document: toWireDocument(document, [...current.values()]), conflicts, recorded: undefined, hasSecret: secretKeys.size > 0 }
    }

    if (options.erasures)
      await options.erasures.recordMerges(tx, ownerId, documentId, pushed, new Set(toInsert.keys()))
    await tx.insert(fields).values([...toInsert.values()])
    if (options.erasures && options.erasures.requiresLifecycle(pushed.filter(field => toInsert.has(field.key))))
      await tx.insert(options.erasures.table).values({ ownerId, key: lifecycleMarker }).onConflictDoNothing()

    if (limits && usageBefore) {
      const usageAfter = await measureUsage(tx, ownerId)
      const grewPastDocuments = usageAfter.documents > limits.maxDocuments && usageAfter.documents > usageBefore.documents
      const grewPastBytes = usageAfter.bytes > limits.maxBytes && usageAfter.bytes > usageBefore.bytes
      // The error rolls back every write of this push.
      if (grewPastDocuments || grewPastBytes)
        throw createPayloadTooLargeError('Storage limit reached', 'STORAGE_LIMIT_EXCEEDED', { limits, usage: usageAfter })
    }

    const [updated] = await tx.update(documents)
      .set({ revision, updatedAt: now, deletedAt: null })
      .where(documentFilter(ownerId, documentId))
      .returning()

    await pruneHistory(tx, ownerId, documentId, revision)
    const recorded = await recordDocumentChange(tx, ownerId, documentId)

    return { document: toWireDocument(updated, [...current.values()]), conflicts, recorded, hasSecret: secretKeys.size > 0 || restricted }
  }

  return {
    erasures: options.erasures && createErasureStore(options.erasures),

    /** Runs `options.prepare` for the account. The feed calls it before its own transaction. */
    async prepare(ownerId: string) {
      await options.prepare?.(ownerId)
    },

    /** Returns all documents of the user, including the markers of deleted documents. */
    async list(ownerId: string) {
      await options.prepare?.(ownerId)
      // One snapshot keeps each document revision consistent with its field rows.
      return db.transaction(async (tx) => {
        const documentRows = await tx.select().from(documents).where(eq(documents.ownerId, ownerId))
        const fieldRows = (await currentFieldsOfOwner(tx, ownerId))
          .filter(row => row.value !== null)
          .map(row => ({ ...row, value: openValue(ownerId, row.documentId, row) }))

        const rowsByDocument = Map.groupBy(fieldRows, row => row.documentId)
        return {
          documents: documentRows.map(document => toWireDocument(document, rowsByDocument.get(document.documentId) ?? [])),
        }
      }, { isolationLevel: 'repeatable read' })
    },

    /**
     * Applies each pushed field whose base revision is current.
     *
     * An accepted edit can restore a document after ordinary removal.
     * Permanent erasure blocks writes to the erased memory and its merged IDs.
     */
    async push(ownerId: string, documentId: string, pushed: PushedField[], legacyClient = false) {
      validatePush(pushed, documentId)
      await options.prepare?.(ownerId)

      const { document, conflicts, recorded, hasSecret } = await db.transaction(tx => writeFields(tx, ownerId, documentId, pushed, legacyClient))
      emitPush(ownerId, recorded, document, hasSecret)
      return { document, conflicts }
    },

    /**
     * {@link push} inside the transaction of the caller, for a feature that moves older data into its documents.
     * It does not run `options.prepare`. Call `publish` after the transaction commits.
     */
    async pushInTransaction(tx: Transaction, ownerId: string, documentId: string, pushed: PushedField[]) {
      validatePush(pushed, documentId)
      const { document, conflicts, recorded, hasSecret } = await writeFields(tx, ownerId, documentId, pushed)
      return { document, conflicts, publish: () => emitPush(ownerId, recorded, document, hasSecret) }
    },

    /** The keys of a document that have a row, a removed key too, inside the transaction of the caller. */
    async storedKeysInTransaction(tx: Transaction, ownerId: string, documentId: string) {
      const rows = await currentFieldsOfDocument(tx, ownerId, documentId)
      return new Set(rows.map(row => row.key))
    },

    /**
     * The current row of each key of a document, a removed key too, with the time of its last change.
     * A removed key has the value `null`.
     */
    async currentFields(ownerId: string, documentId: string) {
      await options.prepare?.(ownerId)
      return db.transaction(async (tx) => {
        const rows = await currentFieldsOfDocument(tx, ownerId, documentId)
        return rows.map(row => ({ key: row.key, revision: row.revision, updatedAt: row.updatedAt, value: openValue(ownerId, documentId, row) }))
      })
    },

    /**
     * Marks a document as deleted and removes its content.
     *
     * The deletion fails with a conflict when another device changed the
     * document after `revision`. That device's edit has priority.
     */
    async remove(ownerId: string, documentId: string, revision: number, legacyClient = false) {
      await options.prepare?.(ownerId)
      let recorded: RecordedChanges | undefined
      let removed: SyncDocument | undefined
      let restricted = false
      await db.transaction(async (tx) => {
        if (options.erasures) {
          await lockAccount(tx, ownerId)
          restricted = await requiresLifecycle(tx, ownerId)
          if (legacyClient && restricted)
            requireUpgrade()
        }
        const document = await lockDocument(tx, ownerId, documentId)
        // A retried deletion, or a document that never reached the server, needs no write.
        if (!document || document.deletedAt)
          return
        if (document.revision !== revision)
          throw createConflictError('Another device changed the document', { revision: document.revision })

        const now = new Date()
        const nextRevision = document.revision + 1
        const live = (await currentFieldsOfDocument(tx, ownerId, documentId)).filter(row => row.value !== null)
        if (live.length > 0) {
          await tx.insert(fields).values(live.map(row => ({ ownerId, documentId, key: row.key, value: null, secret: false, revision: nextRevision, updatedAt: now })))
        }
        const [updated] = await tx.update(documents)
          .set({ revision: nextRevision, updatedAt: now, deletedAt: now })
          .where(documentFilter(ownerId, documentId))
          .returning()

        await pruneHistory(tx, ownerId, documentId, nextRevision)
        recorded = await recordDocumentChange(tx, ownerId, documentId)
        removed = toWireDocument(updated, [])
      })
      if (removed)
        emitPush(ownerId, recorded, removed, restricted)
    },

    /** Calls `listener` after each committed write that the change feed records. */
    onSyncPush(listener: (push: FieldSyncPush) => void) {
      pushListeners.add(listener)
      return () => pushListeners.delete(listener)
    },

    /**
     * The documents with these ids in the shape of the change feed, deleted documents too.
     * The feed calls it inside its own transaction, so the documents match the change rows that it read.
     */
    async readSyncDocuments(tx: Transaction, ownerId: string, documentIds: string[], legacyClient = false): Promise<SyncDocument[]> {
      if (documentIds.length === 0)
        return []
      // One statement reads one snapshot. The feed transaction is READ COMMITTED, so two queries can mix the revision
      // of a document from before a write with its fields from after it.
      const rows = await tx.selectDistinctOn([documents.documentId, fields.key], { document: documents, field: { key: fields.key, revision: fields.revision, value: fields.value, secret: fields.secret } })
        .from(documents)
        .leftJoin(fields, and(eq(fields.ownerId, documents.ownerId), eq(fields.documentId, documents.documentId)))
        .where(and(eq(documents.ownerId, ownerId), inArray(documents.documentId, documentIds)))
        .orderBy(documents.documentId, fields.key, desc(fields.revision))
      // Check after reading rows. A disable that committed before that read must also hide the rows from old devices.
      if (legacyClient && await requiresLifecycle(tx, ownerId))
        return []
      return [...Map.groupBy(rows, row => row.document.documentId).values()].map((group) => {
        const document = group[0].document
        const fieldRows = group.flatMap(row => row.field && row.field.value !== null
          ? [{ key: row.field.key, revision: row.field.revision, value: openValue(ownerId, document.documentId, row.field) }]
          : [])
        return toWireDocument(document, document.deletedAt ? [] : fieldRows)
      })
    },

    /**
     * Gives each document of the account that has no change row one.
     *
     * Documents from before the change feed have no row, also when a later write gave another document of the
     * account its row. The feed calls this at each read, so a device that reads from zero gets every document.
     * A document with a row is skipped, so a read records nothing new after the first one.
     */
    async backfillChanges(tx: Transaction, ownerId: string) {
      const sync = options.sync
      if (!sync)
        return
      const rows = await tx.select({ documentId: documents.documentId })
        .from(documents)
        .leftJoin(accountChanges, and(
          eq(accountChanges.ownerId, documents.ownerId),
          eq(accountChanges.category, sync.category),
          eq(accountChanges.entityId, documents.documentId),
        ))
        .where(and(eq(documents.ownerId, ownerId), isNull(accountChanges.seq)))
      if (rows.length === 0)
        return
      await recordChanges(tx, ownerId, rows.map(row => ({ category: sync.category, entityId: row.documentId })))
    },

    /**
     * Removes the document content of a deleted account, current and past. The
     * document rows stay as deletion markers, the same as after a deletion by
     * the user. A retry finds no content and changes nothing.
     */
    async deleteAllForUser(ownerId: string) {
      await db.transaction(async (tx) => {
        if (options.erasures) {
          const { table, merges } = options.erasures
          await lockAccount(tx, ownerId)
          await tx.delete(table).where(eq(table.ownerId, ownerId))
          await tx.delete(merges).where(eq(merges.ownerId, ownerId))
        }
        const now = new Date()
        await tx.delete(fields).where(eq(fields.ownerId, ownerId))
        await tx.update(documents)
          .set({ updatedAt: now, deletedAt: now })
          .where(and(eq(documents.ownerId, ownerId), isNull(documents.deletedAt)))
      })
    },

    /**
     * Returns the past revisions of a document, newest first.
     *
     * @returns `null` when the document does not exist or belongs to another user.
     */
    async history(ownerId: string, documentId: string, { before, limit }: { before?: number, limit: number }): Promise<FieldSyncHistoryEntry[] | null> {
      await options.prepare?.(ownerId)
      const [document] = await db.select().from(documents).where(documentFilter(ownerId, documentId))
      if (!document)
        return null

      const revisionRows = await db.selectDistinct({ revision: fields.revision })
        .from(fields)
        .where(and(fieldsFilter(ownerId, documentId), before !== undefined ? lt(fields.revision, before) : undefined))
        .orderBy(desc(fields.revision))
        .limit(limit)
      const revisions = revisionRows.map(row => row.revision)
      if (revisions.length === 0)
        return []

      const rows = await db.select().from(fields).where(and(fieldsFilter(ownerId, documentId), inArray(fields.revision, revisions)))
      const byRevision = Map.groupBy(rows, row => row.revision)

      // Pruning or erasure can remove a whole revision between these two reads.
      return revisions.flatMap((revision) => {
        const changes = byRevision.get(revision)
        if (!changes)
          return []
        return {
          revision,
          at: changes[0]!.updatedAt.toISOString(),
          changed: changes.filter(row => row.value !== null).map(row => row.key),
          removed: changes.filter(row => row.value === null).map(row => row.key),
        }
      })
    },

    /**
     * Returns the content of a document at a past revision.
     *
     * @returns `null` when the document does not exist, the revision is newer
     * than the document's current revision, or the history cleanup already
     * removed that revision.
     */
    async snapshot(ownerId: string, documentId: string, revision: number): Promise<FieldSyncSnapshot | null> {
      await options.prepare?.(ownerId)
      const [document] = await db.select().from(documents).where(documentFilter(ownerId, documentId))
      if (!document || revision > document.revision)
        return null

      const [marker] = await db.select({ updatedAt: fields.updatedAt }).from(fields).where(and(fieldsFilter(ownerId, documentId), eq(fields.revision, revision))).limit(1)
      if (!marker)
        return null

      const rows = await db.selectDistinctOn([fields.key])
        .from(fields)
        .where(and(fieldsFilter(ownerId, documentId), lte(fields.revision, revision)))
        .orderBy(fields.key, desc(fields.revision))

      return {
        revision,
        at: marker.updatedAt.toISOString(),
        fields: rows.filter(row => row.value !== null).map(row => ({ key: row.key, value: openValue(ownerId, documentId, row) })),
      }
    },
  }
}

export type FieldSyncStore = ReturnType<typeof createFieldSyncStore>
