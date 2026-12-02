import type { InternalRequestVerifier } from '@proj-airi/internal-auth-shared'

import type { RevenuecatSubscriberClient } from '../services/adapters/revenuecat-subscriber'
import type { HonoEnv } from '../types/hono'

import { createBadRequestError, createSubscriptionActiveError, ok } from '@proj-airi/http-shared'
import { createInternalAuthMiddleware, INTERNAL_SCOPES } from '@proj-airi/internal-auth-shared'
import { Hono } from 'hono'
import { nonEmpty, object, pipe, safeParse, string, trim } from 'valibot'

const UserDeletionCheckRequestSchema = object({
  userId: pipe(string(), trim(), nonEmpty()),
})

/**
 * Synchronous internal boundary called by the Auth service before account deletion.
 * Every request must present a valid request-bound Ed25519 S2S credential from
 * `@proj-airi/internal-auth-shared`. Deployment also blocks `/internal/*` at the public edge.
 */
export function createInternalAuthRoutes(input: {
  internalAuthVerifier: InternalRequestVerifier
  revenuecatSubscriber: Pick<RevenuecatSubscriberClient, 'hasRenewingSubscription'>
}) {
  return new Hono<HonoEnv>()
    .use(
      '/user-deletion/check',
      createInternalAuthMiddleware({
        verifier: input.internalAuthVerifier,
        requiredScope: INTERNAL_SCOPES.AUTH_USER_DELETION_CHECK,
      }),
    )
    // Auth asks this before it sends the deletion email, and again before it revokes
    // external authorizations. The check changes nothing, so a refusal leaves the account whole.
    // A deleted user cannot open the management URL, so a subscription that can still charge refuses.
    .post('/user-deletion/check', async (c) => {
      const parsed = safeParse(UserDeletionCheckRequestSchema, await c.req.json().catch(() => null))
      if (!parsed.success)
        throw createBadRequestError('Invalid user deletion check')

      if (await input.revenuecatSubscriber.hasRenewingSubscription(parsed.output.userId))
        throw createSubscriptionActiveError()
      return ok(c, { deletable: true })
    })
}
