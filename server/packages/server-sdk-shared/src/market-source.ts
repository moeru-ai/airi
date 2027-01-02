import * as v from 'valibot'

/**
 * The document field that records where a synced document came from on the market, for example a character card or a
 * voice. Display models and account files keep the same facts in the `market` field of their feed shape.
 */
export const MARKET_SOURCE_KEY = '/extensions/airi/market'

const MarketVersionSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1))

/**
 * The usage terms that the author declared for one version: what the user can do with the item. Cloud sends them with
 * the acquisition. See proj-airi/backend `docs/ai/adr/2027-01-02-market-usage-terms.md`.
 */
export const MarketTermsSchema = v.object({
  /** The user can share the item itself with others. */
  redistribution: v.boolean(),
  /** The user cannot change it, can change it for their own use, or can also share the changed copy. */
  modification: v.picklist(['none', 'personal', 'share']),
  /** The user can use the item for money. */
  commercialUse: v.boolean(),
  /** The user must name the author when they show or share the item. */
  attribution: v.boolean(),
})

export type MarketTerms = v.InferOutput<typeof MarketTermsSchema>

/**
 * Where an account item came from on the market. The server writes it when the user gets an item, and sets
 * `latestVersion` when the author publishes a newer version than `version`. The user then chooses to update.
 */
export const MarketSourceSchema = v.object({
  itemId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  version: MarketVersionSchema,
  latestVersion: v.optional(MarketVersionSchema),
  /** The usage terms of `version`. Absent on items that the account got before Cloud sent terms. */
  terms: v.optional(MarketTermsSchema),
})

export type MarketSource = v.InferOutput<typeof MarketSourceSchema>
