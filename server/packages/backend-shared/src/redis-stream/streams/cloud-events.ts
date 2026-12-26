import type { StreamPublisher } from '../stream'

import { integer, minValue, nonEmpty, number, optional, picklist, pipe, regex, strictObject, string } from 'valibot'

import { defineStream } from '../stream'

const userIdSchema = pipe(string(), nonEmpty())
const utcDaySchema = pipe(string(), regex(/^\d{4}-\d{2}-\d{2}$/))
const nonNegativeIntSchema = pipe(number(), integer(), minValue(0))
const checkInClientSchema = picklist(['web', 'desktop', 'mobile'])

/**
 * Cloud product lifecycle facts published by AIRI Cloud (`proj-airi/backend`) for asynchronous analytics.
 * Uses a dedicated stream so Cloud's `cloud-inbox` consumer on `account-events` does not receive unknown types.
 *
 * Event IDs are the consumer dedupe keys:
 * - `daily_checkin.completed`: `daily-checkin:<userId>:<day>`.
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
  },
})

export type CloudEventPublisher = StreamPublisher<typeof cloudEventsStream.events>
