import type { StreamPublisher } from '../stream'

import { array, integer, maxLength, minValue, nonEmpty, number, optional, picklist, pipe, record, regex, strictObject, string, unknown } from 'valibot'

import { defineStream } from '../stream'

const userIdSchema = pipe(string(), nonEmpty())
const utcDaySchema = pipe(string(), regex(/^\d{4}-\d{2}-\d{2}$/))
const nonNegativeIntSchema = pipe(number(), integer(), minValue(0))
const checkInClientSchema = picklist(['web', 'desktop', 'mobile'])
const marketItemIdSchema = pipe(string(), nonEmpty(), maxLength(64))
const marketVersionSchema = pipe(number(), integer(), minValue(1))
const marketItemKindSchema = picklist(['character', 'model', 'background', 'voice'])
const marketUrlSchema = pipe(string(), nonEmpty(), maxLength(2048))

/** A Cloud file that the content or the cover names, with the facts that Cloud checked when the author published it. */
const marketFileSchema = strictObject({
  /** The same text as the link in the content or the cover. */
  url: marketUrlSchema,
  sha256: pipe(string(), regex(/^[0-9a-f]{64}$/i)),
  byteSize: pipe(number(), integer(), minValue(1)),
  contentType: pipe(string(), nonEmpty()),
  /** The format of a model file: `vrm` or `live2d-zip`. */
  format: optional(pipe(string(), nonEmpty())),
})

/**
 * Cloud facts published by AIRI Cloud (`proj-airi/backend`) for the Resource API: analytics anchors and market
 * acquisitions that the API writes into the account.
 * Uses a dedicated stream so Cloud's `cloud-inbox` consumer on `account-events` does not receive unknown types.
 *
 * Event IDs are the consumer dedupe keys:
 * - `daily_checkin.completed`: `daily-checkin:<userId>:<day>`.
 * - `market.item_acquired`: one ID for each `acquire` call, so getting an item again writes the card again.
 * - `market.item_updated`: `market-item-updated:<itemId>:<version>`.
 */
export const cloudEventsStream = defineStream({
  key: 'cloud-events',
  maxLength: 100_000,
  events: {
    'daily_checkin.completed': {
      version: 1,
      payload: strictObject({
        userId: userIdSchema,
        day: utcDaySchema,
        grantedFlux: nonNegativeIntSchema,
        rewardFlux: nonNegativeIntSchema,
        currentStreak: optional(nonNegativeIntSchema),
        longestStreak: optional(nonNegativeIntSchema),
        totalDays: optional(nonNegativeIntSchema),
        client: optional(checkInClientSchema),
      }),
    },
    /**
     * A user got the latest version of a market item. `content` is the content of that version.
     *
     * `title`, `coverUrl`, and `files` came after the first release of the event, so they are optional. The consumer
     * deploys first and takes both shapes. A model, a background, or a voice without them goes to the dead letters.
     */
    'market.item_acquired': {
      version: 1,
      payload: strictObject({
        userId: userIdSchema,
        itemId: marketItemIdSchema,
        kind: marketItemKindSchema,
        version: marketVersionSchema,
        content: record(string(), unknown()),
        /** The title of the listing. A model, a background, or a voice takes it as its name. */
        title: optional(pipe(string(), nonEmpty())),
        /** The cover of the listing. */
        coverUrl: optional(marketUrlSchema),
        /** Each Cloud file that the content or the cover names. Empty for a character or a voice. */
        files: optional(array(marketFileSchema)),
      }),
    },
    /** The author of a market item published a new version. An event without `kind` comes from an older Cloud. */
    'market.item_updated': {
      version: 1,
      payload: strictObject({
        itemId: marketItemIdSchema,
        kind: optional(marketItemKindSchema),
        version: marketVersionSchema,
      }),
    },
  },
})

export type CloudEventPublisher = StreamPublisher<typeof cloudEventsStream.events>
