import type { MarketCardSource } from '@proj-airi/server-sdk-shared/v2'

import type { AiriCard } from '../types/airiCard'

import { marketUserServiceAcquireMarketItem } from '@proj-airi/cloud-client'
import { MarketCardSourceSchema } from '@proj-airi/server-sdk-shared/v2'
import { safeParse } from 'valibot'

import { authedFetch } from './auth-fetch'
import { getCloudUrl } from './server'

/** The market item and version a card came from, and whether the author published a newer version. */
export type CardMarketSource = MarketCardSource & { hasUpdate: boolean }

/**
 * Where a character came from on the market, or `undefined` for a character that the user made.
 *
 * The server writes the source when the user gets the item. `hasUpdate` is `true` when the author published a newer
 * version than the one on the card.
 */
export function marketSourceOf(card: AiriCard): CardMarketSource | undefined {
  const parsed = safeParse(MarketCardSourceSchema, card.extensions.airi.market)
  if (!parsed.success)
    return undefined
  return { ...parsed.output, hasUpdate: (parsed.output.latestVersion ?? 0) > parsed.output.version }
}

/**
 * Gets the latest version of a market item again. The server then writes that version over the card of the item,
 * and every device of the account receives it through account sync.
 *
 * Use when:
 * - The user chose to update a market character that has a newer version.
 */
export async function acquireMarketItem(itemId: string) {
  await marketUserServiceAcquireMarketItem({
    baseUrl: getCloudUrl(),
    fetch: authedFetch,
    path: { id: itemId },
    throwOnError: true,
  })
}
