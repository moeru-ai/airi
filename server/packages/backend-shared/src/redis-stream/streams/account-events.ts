import type { StreamPublisher } from '../stream'

import { isoTimestamp, nonEmpty, optional, pipe, strictObject, string } from 'valibot'

import { defineStream } from '../stream'

const userIdSchema = pipe(string(), nonEmpty())
const planSchema = pipe(string(), nonEmpty())
/** RFC 3339 UTC string. Producers write `Date.prototype.toISOString()`. */
const timestampSchema = pipe(string(), isoTimestamp())

/**
 * Account facts shared across AIRI services over Redis Streams.
 * Cloud (`proj-airi/backend`) reads it with the `cloud-inbox` consumer group.
 * The resource API reads `user.deleted` with the `api-user-deletion` consumer group.
 * The key, the types, and the payloads are a cross-repository contract.
 * See `server/docs/ai/adr/2026-10-18-account-events-stream.md`.
 *
 * Event IDs are the consumer dedupe keys:
 * - `subscription.*`: `<provider>:<provider event id>`, so a provider retry delivers one notification.
 * - `user.deleted`: `user-deletion:<userId>`, so a deletion retry runs cleanup idempotently.
 */
export const accountEventsStream = defineStream({
  key: 'account-events',
  maxLength: 100_000,
  events: {
    'subscription.renewed': {
      version: 1,
      payload: strictObject({ userId: userIdSchema, plan: planSchema, periodEnd: timestampSchema }),
    },
    'subscription.payment_failed': {
      version: 1,
      payload: strictObject({ userId: userIdSchema, plan: planSchema, retryAt: optional(timestampSchema) }),
    },
    'user.deleted': {
      version: 1,
      payload: strictObject({ userId: userIdSchema }),
    },
  },
})

export type AccountEventPublisher = StreamPublisher<typeof accountEventsStream.events>
