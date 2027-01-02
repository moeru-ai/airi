import type { MarketSource, MarketTerms } from '@proj-airi/server-sdk-shared/v2'

import { marketUserServiceAcquireMarketItem } from '@proj-airi/cloud-client'
import { MarketSourceSchema } from '@proj-airi/server-sdk-shared/v2'
import { safeParse } from 'valibot'

import { authedFetch } from './auth-fetch'
import { getCloudUrl } from './server'

/** The market item and version that a character, a model, a background, or a voice came from. */
export type MarketItemSource = MarketSource & {
  /** The author published a newer version than the one that the account holds. */
  hasUpdate: boolean
}

/**
 * Reads the market source that the server wrote on an item of the account, or `undefined` for an item that the user
 * made or imported. Every kind uses it: the `/extensions/airi/market` field of a card or a voice, and the `market`
 * field of a model or an account file.
 */
export function marketSourceOf(source: unknown): MarketItemSource | undefined {
  const parsed = safeParse(MarketSourceSchema, source)
  if (!parsed.success)
    return undefined
  return { ...parsed.output, hasUpdate: (parsed.output.latestVersion ?? 0) > parsed.output.version }
}

/**
 * The i18n keys that say the usage terms of a market item, in the order of the market page: redistribution, changes,
 * commercial use, and credit.
 *
 * Use when:
 * - A library shows what the user can do with an item from the market.
 */
export function marketTermKeys(terms: MarketTerms) {
  return [
    `settings.pages.card.market.terms.redistribution.${terms.redistribution ? 'allowed' : 'forbidden'}`,
    `settings.pages.card.market.terms.modification.${terms.modification}`,
    `settings.pages.card.market.terms.commercial_use.${terms.commercialUse ? 'allowed' : 'forbidden'}`,
    `settings.pages.card.market.terms.attribution.${terms.attribution ? 'required' : 'not_required'}`,
  ]
}

/**
 * Gets the latest version of a market item again. The server then writes that version over the row of the item,
 * and every device of the account receives it through account sync.
 *
 * Use when:
 * - The user chose to update an item from the market that has a newer version.
 */
export async function acquireMarketItem(itemId: string) {
  await marketUserServiceAcquireMarketItem({
    baseUrl: getCloudUrl(),
    fetch: authedFetch,
    path: { id: itemId },
    throwOnError: true,
  })
}
