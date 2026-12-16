import type { Database } from '../../../libs/db'

import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { mockDB } from '../../../libs/mock-db'
import { createTestRedis } from '../../../libs/tests/redis'
import { createBillingService } from '../billing/billing-service'
import { createMembershipService } from './index'

import * as schema from '../../../schemas'

const DAY_MS = 24 * 60 * 60 * 1000

describe('membershipService', () => {
  let db: Database
  let membership: ReturnType<typeof createMembershipService>

  const wallet = async (userId = 'member-1') =>
    (await db.select().from(schema.userFlux).where(eq(schema.userFlux.userId, userId)))[0]

  beforeAll(async () => {
    db = await mockDB(schema)
  })

  beforeEach(async () => {
    const redis = createTestRedis()
    const billing = createBillingService(db, redis, { getOptional: async () => null })
    membership = createMembershipService(db, billing)

    await db.delete(schema.userMembership)
    await db.delete(schema.fluxTransaction)
    await db.delete(schema.fluxUsage)
    await db.delete(schema.userFlux)
  })

  it('grants a prepaid pass, stacks same-tier duration, and stays idempotent on replay', async () => {
    const t0 = new Date(Date.now() - 5 * DAY_MS)
    const first = await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_1',
      stripePriceId: 'price_go_30d',
      tier: 'go',
      quota: 1200,
      durationDays: 30,
      customerId: 'cus_1',
      now: t0,
    })

    expect(first.granted).toBe(true)
    expect(first.expiresAt.getTime()).toBe(t0.getTime() + 30 * DAY_MS)
    expect(await wallet()).toMatchObject({
      capacitorQuota: 1200,
      capacitorFlux: 1200,
      capacitorPeriodStart: t0,
      capacitorExpiresAt: first.expiresAt,
    })

    // Replay with same paymentOrderId does not stack twice.
    const replay = await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_1',
      stripePriceId: 'price_go_30d',
      tier: 'go',
      quota: 1200,
      durationDays: 30,
      customerId: 'cus_1',
      now: new Date(t0.getTime() + DAY_MS),
    })
    expect(replay.granted).toBe(false)
    expect(replay.expiresAt.getTime()).toBe(first.expiresAt.getTime())

    // Second distinct purchase stacks +30 days while keeping original periodStart.
    const stacked = await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_2',
      stripePriceId: 'price_go_30d',
      tier: 'go',
      quota: 1200,
      durationDays: 30,
      customerId: 'cus_1',
      now: new Date(t0.getTime() + 10 * DAY_MS),
    })
    expect(stacked.granted).toBe(true)
    expect(stacked.expiresAt.getTime()).toBe(t0.getTime() + 60 * DAY_MS)
    expect(await wallet()).toMatchObject({
      capacitorQuota: 1200,
      capacitorPeriodStart: t0,
      capacitorExpiresAt: stacked.expiresAt,
    })
  })

  it('never clobbers an active Stripe pass or subscription when RevenueCat reports no active entitlement', async () => {
    const now = new Date()
    await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_pass_1',
      stripePriceId: 'price_go_90d',
      tier: 'go',
      quota: 1200,
      durationDays: 90,
      now,
    })

    // RevenueCat sync returns null (no mobile IAP). Stripe pass must remain intact.
    const reconciled = await membership.syncRevenuecatEntitlement('member-1', null)
    expect(reconciled).toMatchObject({ quota: 1200 })
    expect((await wallet())?.capacitorExpiresAt?.getTime()).toBe(now.getTime() + 90 * DAY_MS)
  })

  it('picks the highest-quota active membership across channels', async () => {
    const now = new Date()
    await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_go',
      stripePriceId: 'price_go_30d',
      tier: 'go',
      quota: 1200,
      durationDays: 30,
      now,
    })

    await membership.syncStripeSubscription({
      userId: 'member-1',
      subscriptionId: 'sub_plus_1',
      customerId: 'cus_1',
      stripePriceId: 'price_plus_monthly',
      tier: 'plus',
      quota: 3500,
      status: 'active',
      periodStart: now,
      expiresAt: new Date(now.getTime() + 30 * DAY_MS),
      cancelAtPeriodEnd: false,
    })

    const current = await membership.getCurrentMembership('member-1', now)
    expect(current).toMatchObject({ source: 'stripe_subscription', tier: 'plus', quota: 3500, willRenew: true })
    expect(await wallet()).toMatchObject({ capacitorQuota: 3500 })
  })

  it('reports hasRenewingStripeSubscription only for auto-renewing Stripe subscriptions, not passes or canceled subs', async () => {
    const now = new Date()
    const future = new Date(now.getTime() + 30 * DAY_MS)

    // Prepaid pass never blocks account deletion.
    await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_pass',
      stripePriceId: 'price_go_30d',
      tier: 'go',
      quota: 1200,
      durationDays: 30,
      now,
    })
    expect(await membership.hasRenewingStripeSubscription('member-1', now)).toBe(false)

    // Active auto-renewing Stripe subscription blocks account deletion.
    await membership.syncStripeSubscription({
      userId: 'member-1',
      subscriptionId: 'sub_1',
      customerId: 'cus_1',
      stripePriceId: 'price_go_monthly',
      tier: 'go',
      quota: 1200,
      status: 'active',
      periodStart: now,
      expiresAt: future,
      cancelAtPeriodEnd: false,
    })
    expect(await membership.hasRenewingStripeSubscription('member-1', now)).toBe(true)

    // Once set to cancel at period end, it will not auto-renew.
    await membership.syncStripeSubscription({
      userId: 'member-1',
      subscriptionId: 'sub_1',
      customerId: 'cus_1',
      stripePriceId: 'price_go_monthly',
      tier: 'go',
      quota: 1200,
      status: 'active',
      periodStart: now,
      expiresAt: future,
      cancelAtPeriodEnd: true,
    })
    expect(await membership.hasRenewingStripeSubscription('member-1', now)).toBe(false)
  })

  it('soft-deletes all membership rows on account deletion', async () => {
    const now = new Date()
    await membership.grantPrepaidPass({
      userId: 'member-1',
      paymentOrderId: 'po_del',
      stripePriceId: 'price_go_30d',
      tier: 'go',
      quota: 1200,
      durationDays: 30,
      now,
    })

    await membership.deleteAllForUser('member-1')
    expect(await membership.getCurrentMembership('member-1', now)).toBeNull()
    const rows = await db.select().from(schema.userMembership).where(eq(schema.userMembership.userId, 'member-1'))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.deletedAt).not.toBeNull()
  })
})
