import type Stripe from 'stripe'

import type { Env } from '../../../libs/env'
import type { MembershipService } from '../../../services/domain/membership'
import type { PaymentService } from '../../../services/domain/payment'

import { createBadRequestError, createServiceUnavailableError } from '@proj-airi/backend-shared/http'

import { resolveCheckoutRedirectBase } from '../../../utils/origin'

export function createBillingPortalOperation(
  payment: PaymentService,
  membership: MembershipService | null,
  stripe: Stripe | null,
  env: Env,
) {
  return async (
    user: { id: string },
    request: Request,
  ): Promise<{ url: string }> => {
    if (!stripe)
      throw createServiceUnavailableError('Stripe is not configured', 'STRIPE_NOT_CONFIGURED')

    const customerId = await payment.findCustomerId(user.id, 'stripe')
      ?? (membership ? await membership.findStripeCustomerId(user.id) : null)

    if (!customerId)
      throw createBadRequestError('No Stripe billing profile found for this account', 'NO_STRIPE_CUSTOMER')

    const redirectBase = resolveCheckoutRedirectBase(request, env.ADDITIONAL_TRUSTED_ORIGINS, env.WEB_APP_URL)
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${redirectBase}/settings/flux`,
    })

    return { url: session.url }
  }
}
