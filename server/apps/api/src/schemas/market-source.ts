import type { MarketTerms } from '@proj-airi/server-sdk-shared/v2'

import { integer, jsonb, text } from 'drizzle-orm/pg-core'

/**
 * The columns of a synced document that can come from the market, for example a character card or a voice. The
 * source itself is the `/extensions/airi/market` field. The store derives `market_item_id` from it.
 */
export function marketDocumentColumns() {
  return {
    /** The market item that the document came from, or `null` for a document that the user made. Indexed. */
    marketItemId: text('market_item_id'),
    /** The `cloud-events` entry that last wrote the item into the document. A second delivery of it changes nothing. */
    marketEventId: text('market_event_id'),
  }
}

/**
 * The columns of a directory row that can come from the market, for example a display model or a background. The
 * bytes of such a row stay on the market: `object_key` is `null`, and `market_file_url` names the file.
 * See `server/docs/ai/adr/2027-01-01-market-resources-in-the-library.md`.
 */
export function marketDirectoryColumns() {
  return {
    ...marketDocumentColumns(),
    /** The version of the item that the row holds. */
    marketVersion: integer('market_version'),
    /** The newest version that the author published. A value above `market_version` offers an update. */
    marketLatestVersion: integer('market_latest_version'),
    /** The market file of `market_version`. A published market file never changes. */
    marketFileUrl: text('market_file_url'),
    /** The usage terms of `market_version`, or `null` for a row written before Cloud sent terms. */
    marketTerms: jsonb('market_terms').$type<MarketTerms>(),
  }
}
