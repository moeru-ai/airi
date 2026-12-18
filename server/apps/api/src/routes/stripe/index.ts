import type Redis from 'ioredis'
import type Stripe from 'stripe'

import type { Env } from '../../libs/env'
import type { RateLimitMetrics, RevenueMetrics } from '../../otel'
import type { ConfigKVService } from '../../services/adapters/config-kv'
import type { MembershipService } from '../../services/domain/membership'
import type { PaymentService } from '../../services/domain/payment'
import type { ProductEventService } from '../../services/domain/product-events'
import type { HonoEnv } from '../../types/hono'

import { ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'

import { authGuard } from '../../middlewares/auth'
import { rateLimiter } from '../../middlewares/rate-limit'
import { createCheckoutOperation } from './operations/checkout'
import { createMembershipCheckoutOperation } from './operations/membership-checkout'
import { createBillingPortalOperation } from './operations/portal'
import { createWebhookOperation } from './operations/webhook'
import { createStripePriceCatalog, listStripeMembershipPlans, listStripePackages } from './price-catalog'

export function createStripeRoutes(
  payment: PaymentService,
  stripe: Stripe | null,
  redis: Redis,
  configKV: ConfigKVService,
  env: Env,
  metrics: RevenueMetrics | null,
  rateLimitMetrics: RateLimitMetrics | null,
  productEventService: ProductEventService | null,
  membership: MembershipService | null = null,
) {
  const priceCatalog = stripe ? createStripePriceCatalog(stripe, redis) : null
  const checkout = createCheckoutOperation(payment, stripe, priceCatalog, configKV, env, metrics, productEventService)
  const membershipCheckout = createMembershipCheckoutOperation(payment, membership, stripe, priceCatalog, configKV, env, metrics, productEventService)
  const billingPortal = createBillingPortalOperation(payment, membership, stripe, env)
  const webhook = createWebhookOperation(stripe, env.STRIPE_WEBHOOK_SECRET ?? null, payment, metrics, productEventService, configKV, membership)

  return new Hono<HonoEnv>()
    .get('/packages', async (c) => {
      const fluxProductId = await configKV.getOptional('STRIPE_FLUX_PRODUCT_ID')
      if (!priceCatalog || !fluxProductId)
        // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: clients read a bare array.
        return c.json([])
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: clients read a bare array.
      return c.json(await listStripePackages(priceCatalog, fluxProductId))
    })
    .get('/memberships', authGuard, async (c) => {
      const user = c.get('user')!
      const [plansConfig, resetInterval, current, customerId] = await Promise.all([
        configKV.getOptional('STRIPE_MEMBERSHIP_PLANS'),
        configKV.getOptional('CAPACITOR_RESET_INTERVAL'),
        membership ? membership.getCurrentMembership(user.id) : Promise.resolve(null),
        payment.findCustomerId(user.id, 'stripe'),
      ])
      const plans = priceCatalog && plansConfig && Object.keys(plansConfig).length > 0
        ? await listStripeMembershipPlans(priceCatalog, plansConfig)
        : []
      const hasBillingPortal = Boolean(stripe && (customerId || current?.stripeCustomerId))
      return ok(c, {
        plans,
        current,
        resetInterval: resetInterval ?? null,
        hasBillingPortal,
      })
    })
    .post('/checkout', authGuard, rateLimiter({ max: 10, windowSec: 60, metrics: rateLimitMetrics, routeLabel: 'stripe.checkout' }), async (c) => {
      const body = await c.req.json()
      return ok(c, await checkout(c.get('user')!, body, c.req.raw))
    })
    .post('/membership-checkout', authGuard, rateLimiter({ max: 10, windowSec: 60, metrics: rateLimitMetrics, routeLabel: 'stripe.membership_checkout' }), async (c) => {
      const body = await c.req.json()
      return ok(c, await membershipCheckout(c.get('user')!, body, c.req.raw))
    })
    .post('/portal', authGuard, rateLimiter({ max: 10, windowSec: 60, metrics: rateLimitMetrics, routeLabel: 'stripe.portal' }), async (c) => {
      return ok(c, await billingPortal(c.get('user')!, c.req.raw))
    })
    .post('/webhook', async (c) => {
      const signature = c.req.header('stripe-signature') ?? null
      const body = signature ? await c.req.text() : ''
      // eslint-disable-next-line no-restricted-syntax -- Stripe owns the webhook response.
      return c.json(await webhook(signature, body))
    })
}
