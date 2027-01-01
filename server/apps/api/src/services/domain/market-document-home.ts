import type { Database } from '../../libs/db'
import type { accountVoices } from '../../schemas/account-documents'
import type { characterCards } from '../../schemas/character-cards'
import type { FieldSyncStore } from './field-sync'
import type { MarketAcquisition, MarketItemHome, MarketReference } from './market-items'

import { MARKET_SOURCE_KEY, MarketSourceSchema } from '@proj-airi/server-sdk-shared/v2'
import { and, asc, eq, gt, isNull, or } from 'drizzle-orm'

import * as v from 'valibot'

/** The documents tables of the field-sync kinds that the market writes. Each has the `marketDocumentColumns`. */
type MarketDocumentsTable = typeof characterCards | typeof accountVoices

/** The source field of a document, or `undefined` when it holds none or a broken one. */
export function marketSourceOf(fields: Record<string, unknown>) {
  const parsed = v.safeParse(MarketSourceSchema, fields[MARKET_SOURCE_KEY])
  return parsed.success ? parsed.output : undefined
}

/**
 * Derives `market_item_id` from the source field on every write, so the flow finds every document of an item. Pass it
 * as `deriveColumns` of the store of a kind that the market writes.
 */
export function deriveMarketColumns(fields: Record<string, unknown>) {
  return { marketItemId: marketSourceOf(fields)?.itemId ?? null }
}

/**
 * The home of a field-sync kind that the market writes, for example character cards or voices.
 *
 * Use when:
 * - The kind keeps its market source in the `/extensions/airi/market` field, and its store derives `market_item_id`.
 *
 * Expects:
 * - `fieldsOf` returns the fields of the acquired content without a source, or `undefined` when the content does not fit.
 * - `keep` names the fields that a live document keeps when a newer version is written, for example the name.
 */
export function createMarketDocumentHome(db: Database, options: {
  store: FieldSyncStore
  documents: MarketDocumentsTable
  fieldsOf: (acquisition: MarketAcquisition) => Record<string, unknown> | undefined
  keep?: readonly string[]
  /** See {@link MarketItemHome.relink}. */
  relink?: (content: Record<string, unknown>, references: MarketReference[]) => Record<string, unknown>
}): MarketItemHome {
  const { store, documents } = options

  return {
    relink: options.relink,

    prepare(acquisition) {
      const content = options.fieldsOf(acquisition)
      if (!content)
        return undefined
      // The author does not decide where the document came from.
      const { [MARKET_SOURCE_KEY]: _authored, ...fields } = content

      return async (tx, ownerId, id, change, eventId) => {
        let decided = false
        const result = await store.changeInTransaction(tx, ownerId, id, (current) => {
          const live = current.exists && !current.deleted
          const source = change({ live, source: marketSourceOf(current.fields) })
          if (!source)
            return undefined
          decided = true
          const kept = live ? Object.fromEntries((options.keep ?? []).filter(key => Object.hasOwn(current.fields, key)).map(key => [key, current.fields[key]])) : {}
          return { set: { ...fields, ...kept, [MARKET_SOURCE_KEY]: source }, replace: true }
        })
        if (!decided)
          return undefined
        // The store derives `marketItemId` from the source field. The event id belongs to this writer only.
        await tx.update(documents)
          .set({ marketEventId: eventId })
          .where(and(eq(documents.ownerId, ownerId), eq(documents.documentId, id)))
        return result
      }
    },

    lockAccount: (tx, ownerId) => store.lockAccountInTransaction(tx, ownerId),

    async wroteEvent(tx, ownerId, eventId) {
      const [seen] = await tx.select({ id: documents.documentId })
        .from(documents)
        .where(and(eq(documents.ownerId, ownerId), eq(documents.marketEventId, eventId)))
        .limit(1)
      return !!seen
    },

    async liveRowsOf(tx, ownerId, itemId) {
      const rows = await tx.select({ id: documents.documentId })
        .from(documents)
        .where(and(eq(documents.marketItemId, itemId), eq(documents.ownerId, ownerId), isNull(documents.deletedAt)))
        .orderBy(asc(documents.documentId))
      return rows.map(row => row.id)
    },

    async pageOfItem(itemId, after, limit) {
      return db.select({ ownerId: documents.ownerId, id: documents.documentId })
        .from(documents)
        .where(and(
          eq(documents.marketItemId, itemId),
          isNull(documents.deletedAt),
          after && or(
            gt(documents.ownerId, after.ownerId),
            and(eq(documents.ownerId, after.ownerId), gt(documents.documentId, after.id)),
          ),
        ))
        .orderBy(asc(documents.ownerId), asc(documents.documentId))
        .limit(limit)
    },

    note: (tx, ownerId, id, change) => store.changeInTransaction(tx, ownerId, id, (current) => {
      const source = change({ live: current.exists && !current.deleted, source: marketSourceOf(current.fields) })
      return source ? { set: { [MARKET_SOURCE_KEY]: source } } : undefined
    }),
  }
}
