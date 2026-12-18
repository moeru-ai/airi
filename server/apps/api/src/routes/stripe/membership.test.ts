import type { Database } from '../../libs/db'
import type { ConfigKVService } from '../../services/adapters/config-kv'
import type { StripeMembershipPlanConfig } from '../../services/adapters/config-kv/definitions'
import type { HonoEnv } from '../../types/hono'

import { ApiError } from '@proj-airi/backend-shared/http'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createStripeRoutes } from '.'
import { mockDB } from '../../libs/mock-db'
import { createTestRedis } from '../../libs/tests/redis'
import { createBillingService } from '../../services/domain/billing/billing-service'
import { createMembershipService } from '../../services/domain/membership'
import { createPaymentService } from '../../services/domain/payment'

import * as schema from '../../schemas'

const testUser = { id: 'user-mem-1', name: 'Member User', email: 'member@example.com' }

const testEnv = {
  STRIPE_SECRET_KEY: 'sk_test_fake',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_fake',
  API_SERVER_URL: 'http://localhost:8787',
  WEB_APP_URL: 'https://airi.moeru.ai',
  ADDITIONAL_TRUSTED_ORIGINS: [],
} as never

const plansConfig: Record<string, StripeMembershipPlanConfig> = {
  price_go_monthly: {
    tier: 'go',
    billingKind: 'subscription',
    quota: 1200,
    recommended: false,
    displayOrder: 1,
    copy: { 'en': { name: 'Capacitor Go' }, 'zh-Hans': { name: 'Capacitor Go 轻享月卡' } },
  },
  price_plus_monthly: {
    tier: 'plus',
    billingKind: 'subscription',
    quota: 3500,
    recommended: true,
    displayOrder: 2,
    copy: { en: { name: 'Capacitor Plus' } },
  },
  price_go_30d_pass: {
    tier: 'go',
    billingKind: 'pass',
    quota: 1200,
    durationDays: 30,
    recommended: false,
    displayOrder: 3,
    copy: { en: { name: 'Go 30-Day Pass' } },
  },
  price_go_90d_pass: {
    tier: 'go',
    billingKind: 'pass',
    quota: 1200,
    durationDays: 90,
    recommended: true,
    displayOrder: 4,
    copy: { en: { name: 'Go 90-Day Pass' } },
  },
}

const stripePrices: Record<string, any> = {
  price_go_monthly: {
    id: 'price_go_monthly',
    active: true,
    currency: 'usd',
    unit_amount: 499,
    product: { id: 'prod_go', name: 'Capacitor Go' },
    metadata: {},
    recurring: { interval: 'month', interval_count: 1 },
    currency_options: { cny: { unit_amount: 3500 } },
  },
  price_plus_monthly: {
    id: 'price_plus_monthly',
    active: true,
    currency: 'usd',
    unit_amount: 1399,
    product: { id: 'prod_plus', name: 'Capacitor Plus' },
    metadata: {},
    recurring: { interval: 'month', interval_count: 1 },
    currency_options: { cny: { unit_amount: 9800 } },
  },
  price_go_30d_pass: {
    id: 'price_go_30d_pass',
    active: true,
    currency: 'cny',
    unit_amount: 3500,
    product: { id: 'prod_go_pass', name: 'Go Pass' },
    metadata: {},
    recurring: null,
    currency_options: { usd: { unit_amount: 499 } },
  },
  price_go_90d_pass: {
    id: 'price_go_90d_pass',
    active: true,
    currency: 'cny',
    unit_amount: 8800,
    product: { id: 'prod_go_pass', name: 'Go Quarter Pass' },
    metadata: {},
    recurring: null,
    currency_options: { usd: { unit_amount: 1299 } },
  },
}

function createConfigKV(): ConfigKVService {
  return {
    getOptional: vi.fn(async (key: string) => {
      if (key === 'STRIPE_MEMBERSHIP_PLANS')
        return plansConfig
      if (key === 'STRIPE_PAYMENT_METHODS')
        return ['card', 'wechat_pay', 'alipay']
      if (key === 'STRIPE_PAYMENT_METHOD_OPTIONS')
        return { wechat_pay: { client: 'web' } }
      return null
    }),
    getOrThrow: vi.fn(),
    get: vi.fn(),
    refresh: vi.fn(),
    invalidateCache: vi.fn(),
  } as ConfigKVService
}

describe('stripe memberships and prepaid passes', () => {
  let db: Database
  let payment: ReturnType<typeof createPaymentService>
  let membership: ReturnType<typeof createMembershipService>
  let stripeMock: any
  let productEventService: { track: ReturnType<typeof vi.fn> }
  let app: Hono<HonoEnv>

  beforeAll(async () => {
    db = await mockDB(schema)
  })

  beforeEach(async () => {
    const redis = createTestRedis()
    const billing = createBillingService(db, redis, { getOptional: async () => null })
    payment = createPaymentService(db, billing)
    membership = createMembershipService(db, billing)
    productEventService = { track: vi.fn() }

    await db.delete(schema.userMembership)
    await db.delete(schema.paymentOrder)
    await db.delete(schema.paymentCustomer)
    await db.delete(schema.fluxTransaction)
    await db.delete(schema.userFlux)

    stripeMock = {
      prices: {
        list: vi.fn(async () => ({ data: [] })),
        retrieve: vi.fn(async (id: string) => stripePrices[id]),
      },
      checkout: {
        sessions: {
          create: vi.fn(async (params: any) => ({
            id: `cs_${params.mode}_1`,
            url: `https://checkout.stripe.test/cs_${params.mode}_1`,
            amount_total: 3500,
            currency: params.currency ?? 'usd',
          })),
        },
      },
      billingPortal: {
        sessions: {
          create: vi.fn(async () => ({ url: 'https://billing.stripe.test/portal_1' })),
        },
      },
      subscriptions: {
        retrieve: vi.fn(),
      },
      webhooks: {
        constructEvent: vi.fn((body: string) => JSON.parse(body)),
      },
    }

    const routes = createStripeRoutes(
      payment,
      stripeMock,
      redis,
      createConfigKV(),
      testEnv,
      null,
      null,
      productEventService as never,
      membership,
    )

    app = new Hono<HonoEnv>()
    app.onError((err, c) => {
      if (err instanceof ApiError)
        return c.json({ error: err.errorCode, message: err.message, details: err.details }, err.statusCode)
      return c.json({ error: 'INTERNAL_SERVER_ERROR', message: err.message }, 500)
    })
    app.use('*', async (c, next) => {
      const user = (c.env as any)?.user
      if (user)
        c.set('user', user)
      await next()
    })
    app.route('/api/v1/stripe', routes)
  })

  it('lists configured Stripe subscriptions and prepaid passes with multi-currency prices', async () => {
    const res = await app.fetch(
      new Request('http://localhost/api/v1/stripe/memberships'),
      { user: testUser } as any,
    )
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.current).toBeNull()
    expect(body.hasBillingPortal).toBe(false)
    expect(body.plans).toHaveLength(4)
    expect(body.plans.map((p: any) => p.stripePriceId)).toEqual([
      'price_go_monthly',
      'price_plus_monthly',
      'price_go_30d_pass',
      'price_go_90d_pass',
    ])
    expect(body.plans[0].currencies).toEqual({ usd: '$4.99', cny: 'CN¥35.00' })
    expect(body.plans[3]).toMatchObject({ billingKind: 'pass', durationDays: 90, recommended: true })
  })

  it('checks out a prepaid pass with WeChat Pay / Alipay options and settles Capacitor without crediting purchased Flux', async () => {
    const checkoutRes = await app.fetch(
      new Request('http://localhost/api/v1/stripe/membership-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stripePriceId: 'price_go_30d_pass', currency: 'cny' }),
      }),
      { user: testUser } as any,
    )
    expect(checkoutRes.status).toBe(200)
    expect(await checkoutRes.json()).toEqual({ url: 'https://checkout.stripe.test/cs_payment_1' })

    const createCall = stripeMock.checkout.sessions.create.mock.calls[0][0]
    expect(createCall.mode).toBe('payment')
    expect(createCall.payment_method_types).toEqual(['card', 'wechat_pay', 'alipay'])
    expect(createCall.metadata.planKind).toBe('pass')
    expect(createCall.metadata.durationDays).toBe('30')

    // Deliver Stripe webhook for the prepaid pass.
    const webhookEvent = {
      id: 'evt_pass_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_payment_1',
          mode: 'payment',
          status: 'complete',
          payment_status: 'paid',
          amount_total: 3500,
          currency: 'cny',
          customer: 'cus_pass_1',
          metadata: createCall.metadata,
        },
      },
    }
    const webhookRes = await app.request('/api/v1/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify(webhookEvent),
    })
    expect(webhookRes.status).toBe(200)

    // Purchased Flux wallet must stay 0 while Capacitor holds 1200 Flux.
    const [wallet] = await db.select().from(schema.userFlux).where(eq(schema.userFlux.userId, testUser.id))
    expect(wallet).toMatchObject({ flux: 0, capacitorQuota: 1200, capacitorFlux: 1200 })

    // Duplicate webhook delivery must be idempotent and not stack days twice.
    const expiryAfterFirst = wallet!.capacitorExpiresAt!.getTime()
    await app.request('/api/v1/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify(webhookEvent),
    })
    const [walletAfterReplay] = await db.select().from(schema.userFlux).where(eq(schema.userFlux.userId, testUser.id))
    expect(walletAfterReplay!.capacitorExpiresAt!.getTime()).toBe(expiryAfterFirst)
  })

  it('handles subscription checkout, duplicate subscription guard, Billing Portal, and cancellation webhook', async () => {
    // Checkout subscription succeeds.
    const checkoutRes = await app.fetch(
      new Request('http://localhost/api/v1/stripe/membership-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stripePriceId: 'price_plus_monthly', currency: 'usd' }),
      }),
      { user: testUser } as any,
    )
    expect(checkoutRes.status).toBe(200)
    const createCall = stripeMock.checkout.sessions.create.mock.calls[0][0]
    expect(createCall.mode).toBe('subscription')
    expect(createCall.payment_method_types).toBeUndefined()

    const nowSec = Math.floor(Date.now() / 1000)
    const endSec = nowSec + 30 * 86400
    const stripeSub = {
      id: 'sub_live_1',
      customer: 'cus_sub_1',
      status: 'active',
      cancel_at_period_end: false,
      metadata: createCall.metadata,
      items: {
        data: [{
          price: { id: 'price_plus_monthly' },
          current_period_start: nowSec,
          current_period_end: endSec,
        }],
      },
    }
    stripeMock.subscriptions.retrieve.mockResolvedValue(stripeSub)

    await app.request('/api/v1/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify({
        id: 'evt_sub_checkout',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_subscription_1',
            mode: 'subscription',
            status: 'complete',
            payment_status: 'paid',
            amount_total: 1399,
            currency: 'usd',
            customer: 'cus_sub_1',
            subscription: 'sub_live_1',
            metadata: createCall.metadata,
          },
        },
      }),
    })

    // Second subscription checkout is rejected with 409 SUBSCRIPTION_ACTIVE.
    const duplicateRes = await app.fetch(
      new Request('http://localhost/api/v1/stripe/membership-checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stripePriceId: 'price_go_monthly', currency: 'usd' }),
      }),
      { user: testUser } as any,
    )
    expect(duplicateRes.status).toBe(409)

    // Billing Portal opens cleanly using the stored customerId.
    const portalRes = await app.fetch(
      new Request('http://localhost/api/v1/stripe/portal', { method: 'POST' }),
      { user: testUser } as any,
    )
    expect(portalRes.status).toBe(200)
    expect(await portalRes.json()).toEqual({ url: 'https://billing.stripe.test/portal_1' })

    // Cancellation webhook emits subscription_cancelled and expires Capacitor.
    await app.request('/api/v1/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig_ok' },
      body: JSON.stringify({
        id: 'evt_sub_deleted',
        type: 'customer.subscription.deleted',
        data: {
          object: {
            ...stripeSub,
            status: 'canceled',
          },
        },
      }),
    })

    expect(productEventService.track).toHaveBeenCalledWith(expect.objectContaining({
      action: 'subscription_cancelled',
      userId: testUser.id,
    }))
    const [wallet] = await db.select().from(schema.userFlux).where(eq(schema.userFlux.userId, testUser.id))
    expect(wallet!.capacitorExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now())
  })
})
