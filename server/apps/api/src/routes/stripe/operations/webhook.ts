import type Stripe from 'stripe'

import type { RevenueMetrics } from '../../../otel'
import type { MembershipStatus } from '../../../schemas/membership'
import type { ConfigKVService } from '../../../services/adapters/config-kv'
import type { MembershipService } from '../../../services/domain/membership'
import type { PaymentService } from '../../../services/domain/payment'
import type { ProductEventService } from '../../../services/domain/product-events'

import { useLogger } from '@guiiai/logg'
import { createBadRequestError, createServiceUnavailableError } from '@proj-airi/backend-shared/http'
import { parse } from 'valibot'

import { errorMessageFromUnknown } from '../../../utils/error-message'
import {
  checkoutSessionSchema,
  claimReceiptFromCheckoutSession,
  invoiceSubscriptionId,
  processorReferenceId,
  stripeInvoiceSchema,
  stripeSubscriptionSchema,
  subscriptionPeriodUnix,
} from '../claim'

const logger = useLogger('stripe')

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw)
    return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function mapStripeSubscriptionStatus(status: string): MembershipStatus {
  switch (status) {
    case 'active':
    case 'trialing':
      return 'active'
    case 'past_due':
      return 'past_due'
    case 'canceled':
    case 'incomplete_expired':
    case 'unpaid':
      return 'expired'
    default:
      return 'canceled'
  }
}

/**
 * Verifies a Stripe webhook and settles Flux top-up packs, prepaid Capacitor
 * passes, and auto-renewing Capacitor subscriptions. Unknown events are ignored.
 */
export function createWebhookOperation(
  stripe: Stripe | null,
  webhookSecret: string | null,
  payment: PaymentService,
  metrics: RevenueMetrics | null,
  productEventService: ProductEventService | null,
  configKV: Pick<ConfigKVService, 'getOptional'> | null = null,
  membership: MembershipService | null = null,
) {
  async function syncStripeSubscriptionObject(rawSubscription: unknown): Promise<{
    userId: string
    tier: string
    stripePriceId: string | null
    status: MembershipStatus
    cancelAtPeriodEnd: boolean
  } | null> {
    if (!membership)
      return null

    const sub = parse(stripeSubscriptionSchema, rawSubscription)
    const customerId = processorReferenceId(sub.customer) ?? null
    const userId = sub.metadata?.userId
      ?? (customerId ? await payment.findUserIdByCustomerId('stripe', customerId) : null)

    if (!userId) {
      logger.withFields({ subscriptionId: sub.id, customerId }).warn('Ignoring Stripe subscription without resolvable userId')
      return null
    }

    if (customerId)
      await payment.recordCustomer(userId, 'stripe', customerId)

    const stripePriceId = sub.items?.data[0]?.price?.id ?? sub.metadata?.stripePriceId ?? null
    const plansConfig = await configKV?.getOptional('STRIPE_MEMBERSHIP_PLANS') ?? {}
    const plan = stripePriceId ? plansConfig[stripePriceId] : undefined

    const tier = plan?.tier ?? sub.metadata?.tier ?? 'unknown'
    const quota = plan?.quota ?? parsePositiveInt(sub.metadata?.quota)
    if (!quota) {
      logger.withFields({ subscriptionId: sub.id, stripePriceId, userId }).warn('Ignoring unmapped Stripe subscription price')
      return null
    }

    const mappedStatus = mapStripeSubscriptionStatus(sub.status)
    const period = subscriptionPeriodUnix(sub)
    const now = new Date()
    const periodStart = period ? new Date(period.start * 1000) : now
    const rawExpiresAt = period ? new Date(period.end * 1000) : now
    const expiresAt = mappedStatus === 'expired' && rawExpiresAt > now ? now : rawExpiresAt

    await membership.syncStripeSubscription({
      userId,
      subscriptionId: sub.id,
      customerId,
      stripePriceId,
      tier,
      quota,
      status: mappedStatus,
      periodStart,
      expiresAt,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      metadata: {
        stripeStatus: sub.status,
      },
    })

    return {
      userId,
      tier,
      stripePriceId,
      status: mappedStatus,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
    }
  }

  return async (signature: string | null, body: string): Promise<{ received: true }> => {
    if (!stripe || !webhookSecret)
      throw createServiceUnavailableError('Stripe is not configured', 'STRIPE_NOT_CONFIGURED')

    if (!signature)
      throw createBadRequestError('No signature', 'MISSING_SIGNATURE')

    let event: Stripe.Event
    try {
      event = stripe.webhooks.constructEvent(body, signature, webhookSecret)
    }
    catch (err: unknown) {
      throw createBadRequestError(`Webhook Error: ${errorMessageFromUnknown(err)}`, 'WEBHOOK_ERROR')
    }

    logger.withFields({ type: event.type, id: event.id }).log('Webhook event received')
    metrics?.stripeEvents.add(1, { event_type: event.type })

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = parse(checkoutSessionSchema, event.data.object)
        const customerId = processorReferenceId(session.customer) ?? null

        if (session.mode === 'subscription') {
          const userId = session.metadata?.userId
            ?? (customerId ? await payment.findUserIdByCustomerId('stripe', customerId) : null)
          if (userId && customerId)
            await payment.recordCustomer(userId, 'stripe', customerId)

          const subscriptionId = processorReferenceId(session.subscription)
          let synced: Awaited<ReturnType<typeof syncStripeSubscriptionObject>> = null
          if (subscriptionId && membership) {
            const fullSubscription = await stripe.subscriptions.retrieve(subscriptionId)
            synced = await syncStripeSubscriptionObject(fullSubscription)
          }

          if (session.payment_status === 'paid') {
            metrics?.stripeCheckoutCompleted.add(1)
            if (session.amount_total != null && session.currency) {
              metrics?.stripeRevenue.add(session.amount_total, {
                currency: session.currency ?? null,
                source: 'subscription_checkout',
              })
            }
            const resolvedUserId = synced?.userId ?? userId
            if (resolvedUserId) {
              const posthogDistinctId = session.metadata?.posthogDistinctId
              const posthogSessionId = session.metadata?.posthogSessionId
              void productEventService?.track({
                userId: resolvedUserId,
                feature: 'billing',
                action: 'payment_completed',
                status: 'succeeded',
                eventId: session.id,
                source: 'stripe.webhook',
                metadata: {
                  plan_kind: 'subscription',
                  tier: synced?.tier ?? session.metadata?.tier ?? null,
                  amount_total: session.amount_total ?? null,
                  currency: session.currency ?? null,
                  stripe_price_id: synced?.stripePriceId ?? session.metadata?.stripePriceId ?? null,
                  stripe_checkout_session_id: session.id,
                  stripe_subscription_id: subscriptionId ?? null,
                  stripe_customer_id: customerId,
                  ...(posthogDistinctId && { posthog_distinct_id: posthogDistinctId }),
                  ...(posthogSessionId && { posthog_session_id: posthogSessionId }),
                },
              })
            }
          }
          break
        }

        if (session.mode !== 'payment') {
          logger.withFields({ sessionId: session.id, mode: session.mode }).log('Ignoring non-payment checkout session')
          break
        }

        const paymentOrderId = session.metadata?.payment_order_id
        if (!paymentOrderId) {
          logger.withFields({ sessionId: session.id }).warn('Ignoring checkout session without payment_order_id')
          break
        }

        const receipt = claimReceiptFromCheckoutSession(session, paymentOrderId)
        if (!receipt)
          break

        if (session.metadata?.planKind === 'pass' && membership) {
          const stripePriceId = session.metadata?.stripePriceId ?? null
          const plansConfig = await configKV?.getOptional('STRIPE_MEMBERSHIP_PLANS') ?? {}
          const plan = stripePriceId ? plansConfig[stripePriceId] : undefined

          const tier = plan?.tier ?? session.metadata?.tier ?? null
          const quota = plan?.quota ?? parsePositiveInt(session.metadata?.quota)
          const durationDays = plan?.durationDays ?? parsePositiveInt(session.metadata?.durationDays)

          if (!tier || !quota || !durationDays) {
            logger.withFields({ sessionId: session.id, paymentOrderId, stripePriceId }).warn('Ignoring prepaid pass checkout with incomplete plan metadata')
            break
          }

          const result = await payment.claimOrderWithSideEffect(receipt, async (tx, order) => {
            await membership.grantPrepaidPassInTx(tx, {
              userId: order.userId,
              paymentOrderId: order.id,
              stripePriceId: stripePriceId ?? order.packKey ?? 'unknown',
              tier,
              quota,
              durationDays,
              customerId,
              metadata: {
                sessionId: session.id,
              },
            })
          })

          if (result.applied) {
            await membership.reconcileUserCapacitor(result.userId)
            metrics?.stripeCheckoutCompleted.add(1)
            if (session.amount_total != null && session.currency) {
              metrics?.stripeRevenue.add(session.amount_total, {
                currency: session.currency ?? null,
                source: 'pass_checkout',
              })
            }
            const posthogDistinctId = session.metadata?.posthogDistinctId
            const posthogSessionId = session.metadata?.posthogSessionId
            void productEventService?.track({
              userId: result.userId,
              feature: 'billing',
              action: 'payment_completed',
              status: 'succeeded',
              eventId: session.id,
              source: 'stripe.webhook',
              metadata: {
                plan_kind: 'pass',
                tier,
                duration_days: durationDays,
                quota,
                amount_total: session.amount_total ?? null,
                currency: session.currency ?? null,
                stripe_price_id: stripePriceId,
                stripe_checkout_session_id: session.id,
                stripe_customer_id: customerId,
                ...(posthogDistinctId && { posthog_distinct_id: posthogDistinctId }),
                ...(posthogSessionId && { posthog_session_id: posthogSessionId }),
              },
            })
          }
          break
        }

        const result = await payment.settle(receipt)
        if (result.applied)
          metrics?.stripeCheckoutCompleted.add(1)
        if (result.applied && session.amount_total != null && session.currency) {
          metrics?.stripeRevenue.add(session.amount_total, {
            currency: session.currency ?? null,
            source: 'checkout',
          })
        }
        if (result.applied) {
          const posthogDistinctId = session.metadata?.posthogDistinctId
          const posthogSessionId = session.metadata?.posthogSessionId
          void productEventService?.track({
            userId: result.userId,
            feature: 'billing',
            action: 'payment_completed',
            status: 'succeeded',
            source: 'stripe.webhook',
            metadata: {
              amount_total: session.amount_total ?? null,
              currency: session.currency ?? null,
              flux_amount: result.fluxAmount,
              stripe_price_id: session.metadata?.stripePriceId ?? null,
              stripe_checkout_session_id: session.id,
              stripe_customer_id: customerId,
              ...(posthogDistinctId && { posthog_distinct_id: posthogDistinctId }),
              ...(posthogSessionId && { posthog_session_id: posthogSessionId }),
            },
          })
        }
        break
      }
      case 'checkout.session.expired':
      case 'checkout.session.async_payment_failed': {
        const session = parse(checkoutSessionSchema, event.data.object)
        const paymentOrderId = session.metadata?.payment_order_id
        if (!paymentOrderId) {
          logger.withFields({ sessionId: session.id }).warn('Ignoring checkout session without payment_order_id')
          break
        }

        if (event.type === 'checkout.session.async_payment_failed') {
          await payment.settle({ kind: 'claim', processor: 'stripe', paymentOrderId, processorOrderId: session.id, status: 'canceled' })
          break
        }
        const receipt = claimReceiptFromCheckoutSession(session, paymentOrderId)
        if (receipt)
          await payment.settle(receipt)
        break
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const synced = await syncStripeSubscriptionObject(event.data.object)
        const previousAttributes = event.data.previous_attributes as Record<string, unknown> | undefined
        const justScheduledCancel = event.type === 'customer.subscription.updated'
          && synced?.cancelAtPeriodEnd === true
          && previousAttributes?.cancel_at_period_end === false

        if (synced && (event.type === 'customer.subscription.deleted' || justScheduledCancel)) {
          void productEventService?.track({
            userId: synced.userId,
            feature: 'billing',
            action: 'subscription_cancelled',
            status: 'succeeded',
            eventId: event.id,
            source: 'stripe.webhook',
            metadata: {
              tier: synced.tier,
              stripe_price_id: synced.stripePriceId,
              cancel_at_period_end: synced.cancelAtPeriodEnd,
              stripe_event_type: event.type,
            },
          })
        }
        break
      }
      case 'invoice.paid': {
        if (!membership)
          break
        const invoice = parse(stripeInvoiceSchema, event.data.object)
        const subscriptionId = invoiceSubscriptionId(invoice)
        if (!subscriptionId)
          break

        const fullSubscription = await stripe.subscriptions.retrieve(subscriptionId)
        const synced = await syncStripeSubscriptionObject(fullSubscription)

        if (invoice.billing_reason === 'subscription_cycle' && synced) {
          if (invoice.amount_paid != null && invoice.currency) {
            metrics?.stripeRevenue.add(invoice.amount_paid, {
              currency: invoice.currency ?? null,
              source: 'subscription_renewal',
            })
          }
          void productEventService?.track({
            userId: synced.userId,
            feature: 'billing',
            action: 'payment_completed',
            status: 'succeeded',
            eventId: invoice.id,
            source: 'stripe.webhook',
            metadata: {
              plan_kind: 'subscription',
              billing_reason: invoice.billing_reason,
              tier: synced.tier,
              amount_total: invoice.amount_paid ?? null,
              currency: invoice.currency ?? null,
              stripe_price_id: synced.stripePriceId,
              stripe_subscription_id: subscriptionId,
              stripe_invoice_id: invoice.id,
            },
          })
        }
        break
      }
      default:
        break
    }

    return { received: true }
  }
}
