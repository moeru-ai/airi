import * as v from 'valibot'

/**
 * The document field that records where a synced document came from on the market, for example a character card or a
 * voice. Display models and account files keep the same facts in the `market` field of their feed shape.
 */
export const MARKET_SOURCE_KEY = '/extensions/airi/market'

const MarketVersionSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1))

/**
 * Where an account item came from on the market. The server writes it when the user gets an item, and sets
 * `latestVersion` when the author publishes a newer version than `version`. The user then chooses to update.
 */
export const MarketSourceSchema = v.object({
  itemId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  version: MarketVersionSchema,
  latestVersion: v.optional(MarketVersionSchema),
})

export type MarketSource = v.InferOutput<typeof MarketSourceSchema>
