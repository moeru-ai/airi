import type { InferOutput } from 'valibot'

import type { ClaimReceipt } from '../../services/domain/payment'

import { array, boolean, nullable, number, object, optional, parse, picklist, record, string, union } from 'valibot'

const processorReference = nullable(union([string(), object({ id: string() })]))

export function processorReferenceId(ref: string | { id: string } | null | undefined): string | undefined {
  if (!ref)
    return undefined
  return typeof ref === 'string' ? ref : ref.id
}

/** Fields consumed after Stripe verifies the event signature. */
export const checkoutSessionSchema = object({
  id: string(),
  mode: picklist(['payment', 'subscription', 'setup']),
  status: nullable(picklist(['open', 'complete', 'expired'])),
  payment_status: picklist(['paid', 'unpaid', 'no_payment_required']),
  amount_total: optional(nullable(number())),
  currency: optional(nullable(string())),
  customer: optional(processorReference),
  payment_intent: optional(processorReference),
  subscription: optional(processorReference),
  metadata: optional(nullable(record(string(), string()))),
})

export type CheckoutSession = InferOutput<typeof checkoutSessionSchema>

const subscriptionItemSchema = object({
  price: optional(nullable(object({
    id: string(),
  }))),
  current_period_start: optional(nullable(number())),
  current_period_end: optional(nullable(number())),
})

/** Supports both Stripe API 2025+ (period on items.data[0]) and earlier API shapes (top-level period). */
export const stripeSubscriptionSchema = object({
  id: string(),
  customer: processorReference,
  status: string(),
  cancel_at_period_end: optional(boolean(), false),
  current_period_start: optional(nullable(number())),
  current_period_end: optional(nullable(number())),
  start_date: optional(nullable(number())),
  metadata: optional(nullable(record(string(), string()))),
  items: optional(object({
    data: array(subscriptionItemSchema),
  })),
})

export type StripeSubscriptionPayload = InferOutput<typeof stripeSubscriptionSchema>

/** Supports both Stripe API 2025+ (`parent.subscription_details.subscription`) and earlier `subscription`. */
export const stripeInvoiceSchema = object({
  id: string(),
  customer: optional(processorReference),
  subscription: optional(processorReference),
  parent: optional(nullable(object({
    subscription_details: optional(nullable(object({
      subscription: optional(processorReference),
    }))),
  }))),
  billing_reason: optional(nullable(string())),
  amount_paid: optional(nullable(number())),
  currency: optional(nullable(string())),
})

export type StripeInvoicePayload = InferOutput<typeof stripeInvoiceSchema>

export function invoiceSubscriptionId(invoice: StripeInvoicePayload): string | undefined {
  return processorReferenceId(invoice.parent?.subscription_details?.subscription)
    ?? processorReferenceId(invoice.subscription)
}

export function subscriptionPeriodUnix(sub: StripeSubscriptionPayload): { start: number, end: number } | null {
  const firstItem = sub.items?.data[0]
  const start = firstItem?.current_period_start ?? sub.current_period_start ?? sub.start_date
  const end = firstItem?.current_period_end ?? sub.current_period_end
  if (typeof start !== 'number' || typeof end !== 'number' || end <= 0)
    return null
  return { start, end }
}

/** Returns no claim while payment is pending. Expiration never grants Flux. */
export function claimReceiptFromCheckoutSession(
  input: unknown,
  paymentOrderId: string,
): ClaimReceipt | null {
  const session = parse(checkoutSessionSchema, input)
  if (session.status !== 'expired' && (session.status !== 'complete' || session.payment_status === 'unpaid'))
    return null

  return {
    kind: 'claim',
    processor: 'stripe',
    paymentOrderId,
    processorOrderId: session.id,
    status: session.status === 'expired' ? 'expired' : 'paid',
    amount: session.amount_total ?? undefined,
    currency: session.currency ?? undefined,
    customerId: typeof session.customer === 'string' ? session.customer : session.customer?.id,
    extras: {
      sessionId: session.id,
      paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id,
      mode: session.mode,
      paymentStatus: session.payment_status,
    },
  }
}
