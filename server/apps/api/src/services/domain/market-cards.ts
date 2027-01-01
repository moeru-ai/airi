import type { Database } from '../../libs/db'
import type { CharacterCardService } from './character-cards'

import { useLogger } from '@guiiai/logg'
import { ApiError } from '@proj-airi/backend-shared/http'
import { MARKET_CARD_SOURCE_KEY, marketCardDocumentId, MarketCardSourceSchema, splitCardFields } from '@proj-airi/server-sdk-shared/v2'
import { and, asc, eq, gt, isNull, or } from 'drizzle-orm'

import * as v from 'valibot'

import { characterCards } from '../../schemas/character-cards'

const logger = useLogger('market-cards')

/** Cards of one item that one read of {@link MarketCardService.receiveUpdate} handles. Every page is read. */
const UPDATE_PAGE_SIZE = 100

const CardContentSchema = v.object({ card: v.record(v.string(), v.unknown()) })

export interface MarketAcquisition {
  /** The `cloud-events` entry id. A second delivery of the same entry changes nothing. */
  eventId: string
  userId: string
  itemId: string
  version: number
  /** The content of the version, as Cloud stores it. A character keeps its card in `card`. */
  content: Record<string, unknown>
}

/**
 * The card that getting the item writes: the account's live card of the item, so the market default character that a
 * device wrote and a later acquisition are one card. Without a live card it is `market-<itemId>`, which restores a card
 * that the user deleted. An account can hold several live cards of the item, for example two devices that both used
 * the default character before sign-in. The server card then wins, then the first id, so every retry picks the same.
 */
function cardOfItem(itemId: string, rows: { documentId: string, deletedAt: Date | null }[]) {
  const serverCardId = marketCardDocumentId(itemId)
  const live = rows.filter(row => row.deletedAt === null).map(row => row.documentId).sort()
  return live.includes(serverCardId) ? serverCardId : live[0] ?? serverCardId
}

function sourceOf(fields: Record<string, unknown>) {
  const parsed = v.safeParse(MarketCardSourceSchema, fields[MARKET_CARD_SOURCE_KEY])
  return parsed.success ? parsed.output : undefined
}

/**
 * Writes the market characters that a user got into the synced character cards of the account.
 *
 * Cloud owns the acquisitions. This service is the only writer of the cards that they make, and devices receive the
 * cards through account sync. See `server/docs/ai/adr/2027-01-01-market-acquired-cards.md`.
 */
export function createMarketCardService(db: Database, cards: CharacterCardService) {
  return {
    /**
     * Writes the acquired version over the card of the item. The card gets exactly the content of the version and
     * its source. A newer version that the user was told about stays in `latestVersion`.
     *
     * @returns `false` when the content holds no card.
     */
    async receiveAcquisition(acquisition: MarketAcquisition) {
      const content = v.safeParse(CardContentSchema, acquisition.content)
      if (!content.success)
        return false

      const written = await db.transaction(async (tx) => {
        // Every card of the item in the account, deleted ones too. A device that started from the market default
        // character wrote its card with the same source, and the indexed column finds it. The account lock comes first,
        // so an upload of that card on another replica either commits before this read or waits for this write.
        await cards.lockAccountInTransaction(tx, acquisition.userId)
        const rows = await tx.select({ documentId: characterCards.documentId, marketEventId: characterCards.marketEventId, deletedAt: characterCards.deletedAt })
          .from(characterCards)
          .where(and(eq(characterCards.marketItemId, acquisition.itemId), eq(characterCards.ownerId, acquisition.userId)))
        if (rows.some(row => row.marketEventId === acquisition.eventId))
          return undefined
        const documentId = cardOfItem(acquisition.itemId, rows)

        let stale = false
        const result = await cards.changeInTransaction(tx, acquisition.userId, documentId, (current) => {
          const known = sourceOf(current.fields)
          // `acquire` always takes the latest version, so an entry with an older version than the card is a late
          // redelivery. It must not write the old content over the newer one.
          if (current.exists && !current.deleted && known?.itemId === acquisition.itemId && known.version > acquisition.version) {
            stale = true
            return undefined
          }
          const latestVersion = known?.itemId === acquisition.itemId && known.latestVersion !== undefined && known.latestVersion > acquisition.version
            ? known.latestVersion
            : undefined
          // The author does not decide where the card came from.
          const fields = splitCardFields(content.output.card)
          Reflect.deleteProperty(fields, MARKET_CARD_SOURCE_KEY)
          return {
            set: {
              ...fields,
              [MARKET_CARD_SOURCE_KEY]: { itemId: acquisition.itemId, version: acquisition.version, ...(latestVersion === undefined ? {} : { latestVersion }) },
            },
            replace: true,
          }
        })
        if (stale)
          return undefined
        // The store derives `marketItemId` from the source field. The event id belongs to this writer only.
        await tx.update(characterCards)
          .set({ marketEventId: acquisition.eventId })
          .where(and(eq(characterCards.ownerId, acquisition.userId), eq(characterCards.documentId, documentId)))
        return result
      })
      written?.publish()
      return true
    },

    /**
     * Tells every card of the item that a newer version exists. It changes only `latestVersion`, so a card that the
     * user edited keeps the edits. A deleted card stays deleted. Running it again changes nothing.
     *
     * A card that one account cannot take, for example at its storage limit, is skipped, so every other account still
     * gets the notice. Other errors stop the run, and the stream delivers the event again.
     */
    async receiveUpdate({ itemId, version }: { itemId: string, version: number }) {
      let after: { ownerId: string, documentId: string } | undefined
      for (;;) {
        const page = await db.select({ ownerId: characterCards.ownerId, documentId: characterCards.documentId })
          .from(characterCards)
          .where(and(
            eq(characterCards.marketItemId, itemId),
            isNull(characterCards.deletedAt),
            after && or(
              gt(characterCards.ownerId, after.ownerId),
              and(eq(characterCards.ownerId, after.ownerId), gt(characterCards.documentId, after.documentId)),
            ),
          ))
          .orderBy(asc(characterCards.ownerId), asc(characterCards.documentId))
          .limit(UPDATE_PAGE_SIZE)

        for (const card of page) {
          try {
            const written = await db.transaction(tx => cards.changeInTransaction(tx, card.ownerId, card.documentId, (current) => {
              const source = sourceOf(current.fields)
              if (!current.exists || current.deleted || source?.itemId !== itemId)
                return undefined
              if (source.version >= version || (source.latestVersion ?? 0) >= version)
                return undefined
              return { set: { [MARKET_CARD_SOURCE_KEY]: { ...source, latestVersion: version } } }
            }))
            written?.publish()
          }
          catch (error) {
            if (!(error instanceof ApiError) || error.statusCode >= 500)
              throw error
            logger.withFields({ itemId, version, documentId: card.documentId, errorCode: error.errorCode }).warn('Skipped the update notice of a market card')
          }
        }

        if (page.length < UPDATE_PAGE_SIZE)
          return
        after = page.at(-1)
      }
    },
  }
}

export type MarketCardService = ReturnType<typeof createMarketCardService>
