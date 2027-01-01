import type { MarketSource } from '@proj-airi/server-sdk-shared/v2'

import type { Database } from '../../libs/db'
import type { Transaction } from './account-changes'

import { useLogger } from '@guiiai/logg'
import { ApiError } from '@proj-airi/backend-shared/http'

import { nanoid } from '../../utils/id'

const logger = useLogger('market-items')

/** Rows of one item that one read of {@link MarketItemService.receiveUpdate} handles. Every page is read. */
export const MARKET_UPDATE_PAGE_SIZE = 100

export type MarketItemKind = 'character' | 'model' | 'background' | 'voice'

/** A Cloud file that the content of a version names, with the facts that Cloud checked when the author published it. */
export interface MarketFile {
  /** The same text as the link in the content. */
  url: string
  sha256: string
  byteSize: number
  contentType: string
  /** The format of a model file: `vrm` or `live2d-zip`. */
  format?: string
}

export interface MarketAcquisition {
  /** The `cloud-events` entry id. A second delivery of the same entry changes nothing. */
  eventId: string
  userId: string
  itemId: string
  kind: MarketItemKind
  version: number
  /** The title of the listing, the name of the new row. */
  title?: string
  /** The cover of the listing. */
  coverUrl?: string
  /** The content of the version, as Cloud stores it. */
  content: Record<string, unknown>
  /** Each Cloud file that the content or the cover names. Without it, a model or a background cannot be written. */
  files?: MarketFile[]
}

/** What one row of the item holds now, read under the lock of the row. */
export interface MarketRowState {
  /** The row exists and is not deleted. */
  live: boolean
  source: MarketSource | undefined
}

/** Returns the source to write over the row, or `undefined` to leave the row as it is. */
export type MarketSourceChange = (state: MarketRowState) => MarketSource | undefined

/** A committed write. `publish` sends it to the devices of the account after the transaction commits. */
export interface MarketWritten {
  publish: () => void
}

/**
 * Writes the content of one acquisition into one row, inside the transaction of the caller.
 *
 * It locks the row, reads its state, and asks `change`. With a source, it writes the content and the source, and
 * records `eventId` on the row. A new row gets the content in full. A row that the user changed keeps what its kind
 * keeps, for example the name.
 */
export type MarketItemWriter = (tx: Transaction, ownerId: string, id: string, change: MarketSourceChange, eventId: string) => Promise<MarketWritten | undefined>

/**
 * Where one kind of market item lives in the account: a table, and the store or the service that writes it.
 *
 * Each kind keeps the source of a row in an indexed `market_item_id` column, so the flow finds the row of an item
 * without a special id. The flow decides what to write. The home only reads and writes its rows.
 */
export interface MarketItemHome {
  /** Checks the content of an acquisition. Returns `undefined` when the kind cannot hold it. */
  prepare: (acquisition: MarketAcquisition) => MarketItemWriter | undefined
  /** Takes the lock that every device write of the account takes, so no device write commits between a read and the write. */
  lockAccount: (tx: Transaction, ownerId: string) => Promise<void>
  /** Whether a row of the account was written by this `cloud-events` entry. */
  wroteEvent: (tx: Transaction, ownerId: string, eventId: string) => Promise<boolean>
  /** The ids of the live rows of the item in the account, in id order. */
  liveRowsOf: (tx: Transaction, ownerId: string, itemId: string) => Promise<string[]>
  /** One page of the live rows of the item in every account, in the order of owner and id, after `after`. */
  pageOfItem: (itemId: string, after: MarketRowRef | undefined, limit: number) => Promise<MarketRowRef[]>
  /** Changes only the source of one row, inside the transaction of the caller. */
  note: (tx: Transaction, ownerId: string, id: string, change: MarketSourceChange) => Promise<MarketWritten | undefined>
}

export interface MarketRowRef {
  ownerId: string
  id: string
}

/**
 * Writes the market items that a user got into the account: a character card, a display model, a background, or a
 * voice. All four kinds go through one flow. Only the home of each kind differs.
 *
 * Cloud owns the acquisitions. This service is the only server writer of the rows that they make, and devices receive
 * the rows through account sync. See `server/docs/ai/adr/2027-01-01-market-resources-in-the-library.md`.
 */
export function createMarketItemService(db: Database, homes: Record<MarketItemKind, MarketItemHome>) {
  return {
    /**
     * Writes the acquired version over the row of the item, or adds a row with a new random id. The row gets the
     * content of the version and its source. A newer version that the user was told about stays in `latestVersion`.
     *
     * The row of the item is the first live row of the item in id order. A deleted row stays deleted: getting the
     * item again adds a new row.
     *
     * @returns `false` when the content does not fit the kind.
     */
    async receiveAcquisition(acquisition: MarketAcquisition) {
      const home = homes[acquisition.kind]
      const write = home.prepare(acquisition)
      if (!write)
        return false

      const { itemId, version, userId, eventId } = acquisition
      const written = await db.transaction(async (tx) => {
        await home.lockAccount(tx, userId)
        // A second delivery changes nothing. The event id stays on the row that it wrote, whatever its source is now.
        if (await home.wroteEvent(tx, userId, eventId))
          return undefined

        let moved = false
        const change = (existing: boolean): MarketSourceChange => (state) => {
          // A deletion takes no account lock, so the row can go or lose its source between the read and its row lock.
          if (existing && (!state.live || state.source?.itemId !== itemId)) {
            moved = true
            return undefined
          }
          const known = state.live && state.source?.itemId === itemId ? state.source : undefined
          // `acquire` always takes the latest version, so an entry with an older version than the row is a late
          // redelivery. It must not write the old content over the newer one.
          if (known && known.version > version)
            return undefined
          const latestVersion = known?.latestVersion !== undefined && known.latestVersion > version ? known.latestVersion : undefined
          return { itemId, version, ...(latestVersion === undefined ? {} : { latestVersion }) }
        }

        const [target] = await home.liveRowsOf(tx, userId, itemId)
        if (target) {
          const result = await write(tx, userId, target, change(true), eventId)
          if (!moved)
            return result
        }
        return write(tx, userId, nanoid(), change(false), eventId)
      })
      written?.publish()
      return true
    },

    /**
     * Tells the row of the item in every account that a newer version exists. It changes only `latestVersion`, so a
     * row that the user changed keeps the changes. A deleted row stays deleted. Running it again changes nothing.
     *
     * Without `kind`, from a Cloud that sends none, it looks in the home of each kind. An item has rows in one only.
     *
     * A row that one account cannot take, for example at its storage limit, is skipped, so every other account still
     * gets the notice. Other errors stop the run, and the stream delivers the event again.
     */
    async receiveUpdate({ itemId, version, kind }: { itemId: string, version: number, kind?: MarketItemKind }) {
      const targets = kind ? [homes[kind]] : Object.values(homes)
      for (const home of targets) {
        let after: MarketRowRef | undefined
        for (;;) {
          const page = await home.pageOfItem(itemId, after, MARKET_UPDATE_PAGE_SIZE)
          for (const row of page) {
            try {
              const written = await db.transaction(async (tx) => {
                // Only the row of the item gets the notice, so the update that the notice offers writes this row.
                await home.lockAccount(tx, row.ownerId)
                const [target] = await home.liveRowsOf(tx, row.ownerId, itemId)
                if (target !== row.id)
                  return undefined
                return home.note(tx, row.ownerId, row.id, ({ live, source }) => {
                  if (!live || source?.itemId !== itemId)
                    return undefined
                  if (source.version >= version || (source.latestVersion ?? 0) >= version)
                    return undefined
                  return { ...source, latestVersion: version }
                })
              })
              written?.publish()
            }
            catch (error) {
              if (!(error instanceof ApiError) || error.statusCode >= 500)
                throw error
              logger.withFields({ itemId, version, id: row.id, errorCode: error.errorCode }).warn('Skipped the update notice of a market item')
            }
          }
          if (page.length < MARKET_UPDATE_PAGE_SIZE)
            break
          after = page.at(-1)
        }
      }
    },
  }
}

export type MarketItemService = ReturnType<typeof createMarketItemService>

/** The file of the content link `url`, from the files of the acquisition. */
export function marketFileOf(acquisition: MarketAcquisition, url: string) {
  return acquisition.files?.find(file => file.url === url)
}
