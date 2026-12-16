import type Stripe from 'stripe'

import type { Env } from '../../../libs/env'
import type { RevenueMetrics } from '../../../otel'
import type { ConfigKVService } from '../../../services/adapters/config-kv'
import type { MembershipService } from '../../../services/domain/membership'
import type { PaymentService } from '../../../services/domain/payment'
import type { ProductEventService } from '../../../services/domain/product-events'
import type { StripePriceCatalog } from '../price-catalog'

import { createBadRequestError, createServiceUnavailableError, createSubscriptionActiveError } from '@proj-airi/backend-shared/http'
import { safeParse } from 'valibot'

import { resolveCheckoutRedirectBase } from '../../../utils/origin'
import { MembershipCheckoutBodySchema } from '../schema'

export function createMembershipCheckoutOperation(
  payment: PaymentService,
  membership: MembershipService | null,
  stripe: Stripe | null,
  priceCatalog: StripePriceCatalog | null,
  configKV: ConfigKVService,
  env: Env,
  metrics: RevenueMetrics | null,
  productEventService: ProductEventService | null,
) {
  return async (
    user: { id: string, email: string },
    body: unknown,
    request: Request,
  ): Promise<{ url: string }> => {
    if (!stripe || !priceCatalog || !priceCatalog.getPricesByIds || !membership)
      throw createServiceUnavailableError('Stripe memberships are not configured', 'STRIPE_NOT_CONFIGURED')

    const parsed = safeParse(MembershipCheckoutBodySchema, body)
    if (!parsed.success)
      throw createBadRequestError('Invalid membership checkout request', 'INVALID_REQUEST', parsed.issues)

    const { stripePriceId, currency } = parsed.output
    const plansConfig = await configKV.getOptional('STRIPE_MEMBERSHIP_PLANS') ?? {}
    const plan = plansConfig[stripePriceId]
    if (!plan)
      throw createBadRequestError('Invalid membership plan', 'INVALID_PACKAGE', { stripePriceId })

    const pricesById = await priceCatalog.getPricesByIds([stripePriceId])
    const price = pricesById[stripePriceId]
    if (!price || !price.active)
      throw createBadRequestError('Membership price is not active', 'INVALID_PACKAGE', { stripePriceId })

    if (plan.billingKind === 'subscription' && !price.recurringInterval)
      throw createBadRequestError('Subscription plan must reference a recurring Stripe price', 'INVALID_PACKAGE', { stripePriceId })
    if (plan.billingKind === 'pass' && price.recurringInterval)
      throw createBadRequestError('Prepaid pass plan must reference a one-time Stripe price', 'INVALID_PACKAGE', { stripePriceId })

    const supportedCurrencies = new Set([price.currency, ...Object.keys(price.currencyOptions)])
    if (currency && !supportedCurrencies.has(currency))
      throw createBadRequestError('Currency is not supported for this plan', 'INVALID_CURRENCY', { currency, stripePriceId })

    const redirectBase = resolveCheckoutRedirectBase(request, env.ADDITIONAL_TRUSTED_ORIGINS, env.WEB_APP_URL)
    const posthogIdentity = readPosthogIdentityHeaders(request)

    if (plan.billingKind === 'subscription') {
      if (await membership.hasActiveStripeSubscription(user.id))
        throw createSubscriptionActiveError()

      const customerId = await payment.findCustomerId(user.id, 'stripe') ?? await membership.findStripeCustomerId(user.id) ?? undefined
      const metadata: Record<string, string> = {
        userId: user.id,
        stripePriceId,
        planKind: 'subscription',
        tier: plan.tier,
        quota: String(plan.quota),
        ...(posthogIdentity.distinctId && { posthogDistinctId: posthogIdentity.distinctId }),
        ...(posthogIdentity.sessionId && { posthogSessionId: posthogIdentity.sessionId }),
      }

      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        line_items: [{ price: stripePriceId, quantity: 1 }],
        mode: 'subscription',
        allow_promotion_codes: true,
        success_url: `${redirectBase}/settings/flux?membership=success`,
        cancel_url: `${redirectBase}/settings/flux?membership=canceled`,
        customer: customerId,
        customer_email: customerId ? undefined : user.email,
        metadata,
        subscription_data: { metadata },
      }

      if (currency)
        sessionParams.currency = currency

      const session = await stripe.checkout.sessions.create(sessionParams)
      if (!session.url)
        throw createServiceUnavailableError('Stripe checkout did not return a URL', 'STRIPE_CHECKOUT_URL_MISSING')

      metrics?.stripeCheckoutCreated.add(1)
      void productEventService?.track({
        userId: user.id,
        feature: 'billing',
        action: 'checkout_started',
        status: 'succeeded',
        eventId: session.id,
        source: 'stripe.membership_checkout',
        metadata: {
          plan_kind: 'subscription',
          tier: plan.tier,
          stripe_price_id: stripePriceId,
          quota: plan.quota,
          amount_total: session.amount_total,
          currency: session.currency,
          ...(posthogIdentity.distinctId && { posthog_distinct_id: posthogIdentity.distinctId }),
          ...(posthogIdentity.sessionId && { posthog_session_id: posthogIdentity.sessionId }),
        },
      })

      return { url: session.url }
    }

    // Prepaid time pass (`mode: 'payment'`) — supports WeChat Pay, Alipay, Card, and Link.
    const durationDays = plan.durationDays!
    const order = await payment.openPending({
      userId: user.id,
      processor: 'stripe',
      packKey: stripePriceId,
      fluxAmount: plan.quota,
      currency,
    })

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      line_items: [{ price: stripePriceId, quantity: 1 }],
      mode: 'payment',
      allow_promotion_codes: true,
      success_url: `${redirectBase}/settings/flux?membership=success`,
      cancel_url: `${redirectBase}/settings/flux?membership=canceled`,
      customer: order.customerId,
      customer_email: order.customerId ? undefined : user.email,
      customer_creation: order.customerId ? undefined : 'always',
      metadata: {
        payment_order_id: order.id,
        userId: user.id,
        stripePriceId,
        planKind: 'pass',
        tier: plan.tier,
        quota: String(plan.quota),
        durationDays: String(durationDays),
        ...(posthogIdentity.distinctId && { posthogDistinctId: posthogIdentity.distinctId }),
        ...(posthogIdentity.sessionId && { posthogSessionId: posthogIdentity.sessionId }),
      },
    }

    const paymentMethods = await configKV.getOptional('STRIPE_PAYMENT_METHODS')
    const paymentMethodOptions = await configKV.getOptional('STRIPE_PAYMENT_METHOD_OPTIONS') ?? {}

    if (paymentMethods)
      sessionParams.payment_method_types = paymentMethods as Stripe.Checkout.SessionCreateParams['payment_method_types']
    if (Object.keys(paymentMethodOptions).length > 0)
      sessionParams.payment_method_options = paymentMethodOptions as Stripe.Checkout.SessionCreateParams['payment_method_options']
    if (currency)
      sessionParams.currency = currency

    let session: Stripe.Checkout.Session
    try {
      session = await stripe.checkout.sessions.create(sessionParams)
    }
    catch (error) {
      await payment.abandon(order.id)
      throw error
    }

    if (!session.url) {
      await payment.abandon(order.id)
      throw createServiceUnavailableError('Stripe checkout did not return a URL', 'STRIPE_CHECKOUT_URL_MISSING')
    }

    await payment.bindProcessorOrder(order.id, {
      processorOrderId: session.id,
      amount: session.amount_total ?? undefined,
      currency: session.currency ?? currency,
    })

    metrics?.stripeCheckoutCreated.add(1)
    void productEventService?.track({
      userId: user.id,
      feature: 'billing',
      action: 'checkout_started',
      status: 'succeeded',
      eventId: order.id,
      source: 'stripe.membership_checkout',
      metadata: {
        plan_kind: 'pass',
        tier: plan.tier,
        duration_days: durationDays,
        stripe_price_id: stripePriceId,
        quota: plan.quota,
        amount_total: session.amount_total,
        currency: session.currency,
        ...(posthogIdentity.distinctId && { posthog_distinct_id: posthogIdentity.distinctId }),
        ...(posthogIdentity.sessionId && { posthog_session_id: posthogIdentity.sessionId }),
      },
    })

    return { url: session.url }
  }
}

function readPosthogIdentityHeaders(request: Request) {
  const distinctId = readStripeMetadataHeader(request, 'x-posthog-distinct-id')
  const sessionId = readStripeMetadataHeader(request, 'x-posthog-session-id')
  return {
    ...(distinctId && { distinctId }),
    ...(sessionId && { sessionId }),
  }
}

function readStripeMetadataHeader(request: Request, name: string) {
  const value = request.headers.get(name)?.trim()
  if (!value)
    return undefined

  return value.slice(0, 200)
}
