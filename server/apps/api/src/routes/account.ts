import type { AuthInternalClient } from '../services/adapters/auth-internal'
import type { RevenuecatSubscriberClient } from '../services/adapters/revenuecat-subscriber'
import type { MembershipService } from '../services/domain/membership'
import type { HonoEnv } from '../types/hono'

import { createBadRequestError, createSubscriptionActiveError, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { literal, safeParse, strictObject } from 'valibot'

import { authGuard } from '../middlewares/auth'

const DeleteAccountRequestSchema = strictObject({
  confirm: literal(true),
})

export interface AccountRoutesDeps {
  revenuecatSubscriber: Pick<RevenuecatSubscriberClient, 'hasRenewingSubscription'>
  membershipService?: Pick<MembershipService, 'hasRenewingStripeSubscription'>
  authInternalClient: AuthInternalClient
}

/**
 * Account lifecycle routes orchestrated by the Resource API.
 * Enforces business subscription rules locally before delegating authoritative
 * identity deletion to the Auth service over signed internal S2S HTTP.
 */
export function createAccountRoutes(deps: AccountRoutesDeps) {
  return new Hono<HonoEnv>()
    .use('/delete', authGuard)
    .post('/delete', async (c) => {
      const parsed = safeParse(DeleteAccountRequestSchema, await c.req.json().catch(() => null))
      if (!parsed.success)
        throw createBadRequestError('Account deletion requires explicit confirmation')

      const user = c.get('user')!
      // A deleted user cannot open subscription management URLs, so block deletion
      // while a RevenueCat or Stripe subscription can still auto-renew.
      // Prepaid passes do not auto-renew and therefore do not block deletion.
      if (await deps.revenuecatSubscriber.hasRenewingSubscription(user.id))
        throw createSubscriptionActiveError()
      if (deps.membershipService && await deps.membershipService.hasRenewingStripeSubscription(user.id))
        throw createSubscriptionActiveError()

      const result = await deps.authInternalClient.deleteAccount({
        userId: user.id,
        headers: c.req.raw.headers,
      })

      for (const cookie of result.setCookies)
        c.header('Set-Cookie', cookie, { append: true })

      return ok(c, { success: true, message: 'User deleted' })
    })
}
