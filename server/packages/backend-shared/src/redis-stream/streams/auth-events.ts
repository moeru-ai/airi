import type { StreamPublisher } from '../stream'

import { nonEmpty, picklist, pipe, strictObject, string } from 'valibot'

import { defineStream } from '../stream'

const userIdSchema = pipe(string(), nonEmpty())

/**
 * Auth lifecycle facts published by the Auth service for asynchronous analytics.
 * Uses a dedicated stream so Cloud (`proj-airi/backend`) does not receive unknown event types on `account-events`.
 *
 * Event IDs are the consumer dedupe keys:
 * - `user.signed_up`: `user-signup:<userId>`.
 */
export const authEventsStream = defineStream({
  key: 'auth-events',
  maxLength: 100_000,
  events: {
    'user.signed_up': {
      version: 1,
      payload: strictObject({
        userId: userIdSchema,
        source: picklist(['better-auth.user.create']),
      }),
    },
  },
})

export type AuthEventPublisher = StreamPublisher<typeof authEventsStream.events>
