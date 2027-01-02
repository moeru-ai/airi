import type { MarketSource, MarketTerms } from '@proj-airi/server-sdk-shared/v2'

import type { Database } from '../../libs/db'
import type { Transaction } from './account-changes'

import { useLogger } from '@guiiai/logg'
import { ApiError } from '@proj-airi/backend-shared/http'

import { nanoid } from '../../utils/id'

const logger = useLogger('market-items')

/** Rows of one item that one read of {@link MarketItemService.receiveUpdate} handles. Every page is read. */
export const MARKET_UPDATE_PAGE_SIZE = 100

export type MarketItemKind = 'character' | 'model' | 'background' | 'voice'

/** The kinds that a character can use. Cloud lists them in the `requires` of the character. */
export type MarketDependencyKind = Exclude<MarketItemKind, 'character'>

/**
 * The order in which one acquisition takes the account locks of its kinds. Every acquisition takes them in this
 * order, so two acquisitions of one account never wait on each other.
 */
const LOCK_ORDER: readonly MarketItemKind[] = ['model', 'background', 'voice', 'character']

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
  /** The items that a character uses. The user gets each of them together with the character. */
  requires?: MarketRequirement[]
  /** The usage terms of the version. The row keeps them in its source. */
  terms?: MarketTerms
}

/** One item that an acquired character uses, with the latest version of the item. */
export interface MarketRequirement {
  itemId: string
  kind: MarketDependencyKind
  version: number
  title?: string
  coverUrl?: string
  content: Record<string, unknown>
  files?: MarketFile[]
  /** The id that the card of the character uses for the item. A voice has none: the card holds its values. */
  localId?: string
  /** The usage terms of the version. */
  terms?: MarketTerms
}

/** One id of a card that names an item of the character, and the id that the card uses for the row of the item in the account. */
export interface MarketReference {
  kind: MarketDependencyKind
  /** The id in the card as the author published it. */
  localId: string
  /** The id that a card of this account uses for the row. */
  accountId: string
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
  /** The id of a new row. Without it, a new row gets a random id. */
  newRowId?: () => string
  /**
   * The id that a card uses for a row, for example the local id of a background. Without it, a card uses the row id.
   *
   * @returns `undefined` for a row that no device can find under a local id.
   */
  referenceOf?: (id: string) => string | undefined
  /**
   * The content of an acquisition with each reference of its card moved to the row in the account. Only a kind whose
   * content names other items has it, that is a character.
   */
  relink?: (content: Record<string, unknown>, references: MarketReference[]) => Record<string, unknown>
}

export interface MarketRowRef {
  ownerId: string
  id: string
}

/**
 * Reads the source of one row under its row lock, and writes nothing.
 *
 * @returns The source, or `undefined` when the row is gone or no longer holds the item.
 */
async function liveSourceOf(tx: Transaction, home: MarketItemHome, userId: string, id: string, itemId: string) {
  let source: MarketSource | undefined
  await home.note(tx, userId, id, (state) => {
    if (state.live && state.source?.itemId === itemId)
      source = state.source
    return undefined
  })
  return source
}

/**
 * Writes one version of an item into its row in the account, inside the transaction of the caller, under the account
 * lock of its kind. It writes over the row of the item, or adds a row.
 *
 * @returns The id of the row, and the write to publish, or no write when the row holds a newer version.
 */
async function writeRow(tx: Transaction, home: MarketItemHome, write: MarketItemWriter, userId: string, item: { itemId: string, version: number, terms?: MarketTerms }, eventId: string): Promise<{ id: string, written: MarketWritten | undefined }> {
  const { itemId, version, terms } = item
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
    return { itemId, version, ...(latestVersion === undefined ? {} : { latestVersion }), ...(terms === undefined ? {} : { terms }) }
  }

  const [target] = await home.liveRowsOf(tx, userId, itemId)
  if (target) {
    const written = await write(tx, userId, target, change(true), eventId)
    if (!moved)
      return { id: target, written }
  }
  const id = home.newRowId ? home.newRowId() : nanoid()
  return { id, written: await write(tx, userId, id, change(false), eventId) }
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
     * Writes the acquired version over the row of the item, or adds a row with a new id. The row gets the content of
     * the version and its source. A newer version that the user was told about stays in `latestVersion`.
     *
     * The row of the item is the first live row of the item in id order. A deleted row stays deleted: getting the
     * item again adds a new row.
     *
     * A character comes with the items that it uses, in one transaction. An item that the account already has keeps
     * its row and its version, and its own update notice offers a newer one. Another item gets a new row. The card
     * then names each of these rows instead of the ids of the author.
     *
     * @returns `false` when the content does not fit the kind, or when an item of the character does not fit its kind.
     */
    async receiveAcquisition(acquisition: MarketAcquisition) {
      const { requires = [], userId, eventId } = acquisition
      const home = homes[acquisition.kind]
      const { relink } = home
      if (!home.prepare(acquisition) || (requires.length > 0 && !relink))
        return false
      const dependencies: { requirement: MarketRequirement, home: MarketItemHome, write: MarketItemWriter }[] = []
      for (const requirement of requires) {
        const write = homes[requirement.kind].prepare({ ...requirement, eventId, userId })
        if (!write)
          return false
        dependencies.push({ requirement, home: homes[requirement.kind], write })
      }

      const written = await db.transaction(async (tx) => {
        const kinds = new Set<MarketItemKind>([acquisition.kind, ...requires.map(requirement => requirement.kind)])
        for (const kind of LOCK_ORDER.filter(kind => kinds.has(kind)))
          await homes[kind].lockAccount(tx, userId)
        // A second delivery changes nothing. The event id stays on the row that it wrote, whatever its source is now.
        if (await home.wroteEvent(tx, userId, eventId))
          return []
        // A late redelivery of an older version must not add the items of that version, for example one that the user
        // deleted since.
        const [row] = await home.liveRowsOf(tx, userId, acquisition.itemId)
        const current = row === undefined ? undefined : await liveSourceOf(tx, home, userId, row, acquisition.itemId)
        if (current && current.version > acquisition.version)
          return []

        // A deletion takes no account lock, so each row that the card reuses is read again under its row lock. Every
        // row lock comes before the first write, because a write takes the change cursor of the account, and a device
        // rename takes its row lock first and the cursor next.
        const reused: (string | undefined)[] = []
        for (const { requirement, home: dependencyHome } of dependencies) {
          const [found] = await dependencyHome.liveRowsOf(tx, userId, requirement.itemId)
          reused.push(found !== undefined && await liveSourceOf(tx, dependencyHome, userId, found, requirement.itemId) ? found : undefined)
        }

        const results: MarketWritten[] = []
        const references: MarketReference[] = []
        for (const [index, { requirement, home: dependencyHome, write }] of dependencies.entries()) {
          let id = reused[index]
          if (id === undefined) {
            const added = await writeRow(tx, dependencyHome, write, userId, requirement, eventId)
            id = added.id
            if (added.written)
              results.push(added.written)
          }
          const accountId = dependencyHome.referenceOf ? dependencyHome.referenceOf(id) : id
          if (requirement.localId !== undefined && accountId !== undefined)
            references.push({ kind: requirement.kind, localId: requirement.localId, accountId })
        }

        const content = relink && references.length > 0 ? relink(acquisition.content, references) : acquisition.content
        const write = home.prepare({ ...acquisition, content })
        if (!write)
          throw new Error(`The ${acquisition.kind} content stopped fitting its kind after its references moved`)
        const { written } = await writeRow(tx, home, write, userId, acquisition, eventId)
        return written ? [...results, written] : results
      })
      for (const result of written)
        result.publish()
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
