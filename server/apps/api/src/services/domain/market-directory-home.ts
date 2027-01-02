import type { MarketSource } from '@proj-airi/server-sdk-shared/v2'

import type { Database } from '../../libs/db'
import type { AccountFileRow, accountFiles } from '../../schemas/account-files'
import type { DisplayModelRow, displayModels } from '../../schemas/display-models'
import type { ObjectStore } from '../adapters/object-store'
import type { RecordedChanges, Transaction } from './account-changes'
import type { MarketAcquisition, MarketItemHome } from './market-items'

import { createNotFoundError } from '@proj-airi/backend-shared/http'
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm'

import { recordChanges } from './account-changes'

/** The directory tables that the market writes. Each has the `marketDirectoryColumns`. */
type MarketDirectoryTable = typeof displayModels | typeof accountFiles
type RowOf<Table extends MarketDirectoryTable> = Table extends typeof displayModels ? DisplayModelRow : AccountFileRow

/** Where a device downloads the bytes: a signed link into object storage, or the market file of a row from the market. */
export async function downloadUrlOf(objectStore: ObjectStore, objectKey: string | null, marketUrl: string | null) {
  if (objectKey)
    return objectStore.createDownloadUrl(objectKey)
  if (marketUrl)
    return marketUrl
  throw createNotFoundError('The file has no stored bytes')
}

/** The source of a directory row, or `undefined` for a row that the user added. */
export function marketSourceOfRow(row: Pick<DisplayModelRow, 'marketItemId' | 'marketVersion' | 'marketLatestVersion' | 'marketTerms'>): MarketSource | undefined {
  if (row.marketItemId === null || row.marketVersion === null)
    return undefined
  return {
    itemId: row.marketItemId,
    version: row.marketVersion,
    ...(row.marketLatestVersion === null ? {} : { latestVersion: row.marketLatestVersion }),
    ...(row.marketTerms === null ? {} : { terms: row.marketTerms }),
  }
}

/** The columns that record the source of a row. */
export function marketSourceColumnsOf(source: MarketSource, eventId: string) {
  return { marketItemId: source.itemId, marketVersion: source.version, marketLatestVersion: source.latestVersion ?? null, marketTerms: source.terms ?? null, marketEventId: eventId }
}

/**
 * The home of a directory kind that the market writes, for example display models or account files.
 *
 * A row from the market is `ready` at once. Its bytes stay on the market, so it has no object key and counts against
 * no storage quota. The service of the kind owns the values of a row and the push to the devices.
 *
 * Expects:
 * - `prepare` returns `put`, which writes the content and the source columns: an insert for a new row, an update of
 *   the live row otherwise. It returns the written row.
 * - `lockAccount` is the lock that the uploads of the kind take.
 */
export function createMarketDirectoryHome<Table extends MarketDirectoryTable>(db: Database, options: {
  table: Table
  category: 'display-model' | 'file'
  lockAccount: (tx: Transaction, ownerId: string) => Promise<void>
  prepare: (acquisition: MarketAcquisition) => ((tx: Transaction, ownerId: string, id: string, current: RowOf<Table> | undefined, columns: ReturnType<typeof marketSourceColumnsOf>) => Promise<RowOf<Table>>) | undefined
  emit: (ownerId: string, recorded: RecordedChanges, row: RowOf<Table>) => void
  /** See {@link MarketItemHome.newRowId}. */
  newRowId?: () => string
  /** See {@link MarketItemHome.referenceOf}. */
  referenceOf?: (id: string) => string | undefined
}): MarketItemHome {
  // NOTICE:
  // Drizzle does not type a query over a generic table type (TS2345 on `from` and `update`, seen on 2027-01-01).
  // Both tables declare the same `marketDirectoryColumns` and the columns below, so the queries use one table type.
  // Source: `drizzle-orm` `TableLikeHasEmptySelection` and `PgUpdateSetSource` resolve per concrete table.
  // Removal condition: Drizzle types a query over a generic table, or the directory kinds share one table.
  const table = options.table as unknown as typeof accountFiles

  async function rowFor(tx: Transaction, ownerId: string, id: string) {
    const [row] = await tx.select().from(table).where(and(eq(table.ownerId, ownerId), eq(table.id, id))).for('update')
    return row as unknown as RowOf<Table> | undefined
  }

  function stateOf(row: RowOf<Table> | undefined) {
    return { live: !!row && row.status === 'ready' && !row.deletedAt, source: row ? marketSourceOfRow(row) : undefined }
  }

  return {
    newRowId: options.newRowId,
    referenceOf: options.referenceOf,

    prepare(acquisition) {
      const put = options.prepare(acquisition)
      if (!put)
        return undefined
      return async (tx, ownerId, id, change, eventId) => {
        const current = await rowFor(tx, ownerId, id)
        const source = change(stateOf(current))
        if (!source)
          return undefined
        const row = await put(tx, ownerId, id, current, marketSourceColumnsOf(source, eventId))
        const recorded = await recordChanges(tx, ownerId, [{ category: options.category, entityId: id }])
        return { publish: () => options.emit(ownerId, recorded, row) }
      }
    },

    lockAccount: options.lockAccount,

    async wroteEvent(tx, ownerId, eventId) {
      const [seen] = await tx.select({ id: table.id })
        .from(table)
        .where(and(eq(table.ownerId, ownerId), eq(table.marketEventId, eventId)))
        .limit(1)
      return !!seen
    },

    async liveRowsOf(tx, ownerId, itemId) {
      const rows = await tx.select({ id: table.id })
        .from(table)
        .where(and(eq(table.marketItemId, itemId), eq(table.ownerId, ownerId), eq(table.status, 'ready'), isNull(table.deletedAt)))
        .orderBy(asc(table.id))
      return rows.map(row => row.id)
    },

    async pageOfItem(itemId, after, limit) {
      return db.select({ ownerId: table.ownerId, id: table.id })
        .from(table)
        .where(and(
          eq(table.marketItemId, itemId),
          eq(table.status, 'ready'),
          isNull(table.deletedAt),
          after && or(gt(table.ownerId, after.ownerId), and(eq(table.ownerId, after.ownerId), gt(table.id, after.id))),
        ))
        .orderBy(asc(table.ownerId), asc(table.id))
        .limit(limit)
    },

    async note(tx, ownerId, id, change) {
      const source = change(stateOf(await rowFor(tx, ownerId, id)))
      if (!source)
        return undefined
      const [row] = await tx.update(table)
        .set({ marketLatestVersion: source.latestVersion ?? null, revision: sql`${table.revision} + 1`, updatedAt: new Date() })
        .where(and(eq(table.ownerId, ownerId), eq(table.id, id)))
        .returning()
      const recorded = await recordChanges(tx, ownerId, [{ category: options.category, entityId: id }])
      return { publish: () => options.emit(ownerId, recorded, row as unknown as RowOf<Table>) }
    },
  }
}
