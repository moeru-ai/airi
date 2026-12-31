import type { Database } from '../../../libs/db'
import type { MembershipSource, MembershipStatus, UserMembership } from '../../../schemas/membership'
import type { BillingService, CapacitorPeriod } from '../billing/billing-service'

import { useLogger } from '@guiiai/logg'
import { and, eq, gt, isNull } from 'drizzle-orm'

import * as schema from '../../../schemas/membership'

const logger = useLogger('membership')

const DAY_MS = 24 * 60 * 60 * 1000

export type MembershipTransaction = Pick<Database, 'select' | 'insert' | 'update'>

export interface CurrentMembership {
  id: string
  source: MembershipSource
  sourceRef: string
  tier: string
  status: MembershipStatus
  quota: number
  periodStart: string
  expiresAt: string
  willRenew: boolean
  cancelAtPeriodEnd: boolean
  stripePriceId: string | null
  stripeCustomerId: string | null
}

export interface SyncStripeSubscriptionInput {
  userId: string
  subscriptionId: string
  customerId: string | null
  stripePriceId: string | null
  tier: string
  quota: number
  status: MembershipStatus
  periodStart: Date
  expiresAt: Date
  cancelAtPeriodEnd: boolean
  metadata?: Record<string, unknown>
}

export interface GrantPrepaidPassInput {
  userId: string
  paymentOrderId: string
  stripePriceId: string
  tier: string
  quota: number
  durationDays: number
  customerId?: string | null
  metadata?: Record<string, unknown>
  now?: Date
}

export interface RevenuecatEntitlementSnapshot {
  tier: string
  quota: number
  periodStart: Date
  expiresAt: Date
  willRenew?: boolean
  metadata?: Record<string, unknown>
}

/**
 * Picks the single winning active membership across all payment channels.
 * Highest monthly/cycle quota wins (so an upgrade to Plus takes effect immediately),
 * breaking ties by the latest expiry and then the latest period start.
 */
export function selectWinningMembership(rows: UserMembership[], now: Date = new Date()): UserMembership | null {
  const active = rows.filter(row =>
    row.deletedAt === null
    && row.status === 'active'
    && row.expiresAt > now,
  )
  if (active.length === 0)
    return null

  active.sort((left, right) => {
    if (right.quota !== left.quota)
      return right.quota - left.quota
    const expiryDiff = right.expiresAt.getTime() - left.expiresAt.getTime()
    if (expiryDiff !== 0)
      return expiryDiff
    return right.periodStart.getTime() - left.periodStart.getTime()
  })

  return active[0]!
}

function toCurrentMembership(row: UserMembership): CurrentMembership {
  return {
    id: row.id,
    source: row.source,
    sourceRef: row.sourceRef,
    tier: row.tier,
    status: row.status,
    quota: row.quota,
    periodStart: row.periodStart.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    willRenew: row.willRenew,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    stripePriceId: row.stripePriceId,
    stripeCustomerId: row.stripeCustomerId,
  }
}

function readGrantedOrderIds(metadata: Record<string, unknown> | null | undefined): string[] {
  const raw = metadata?.grantedOrderIds
  if (!Array.isArray(raw))
    return []
  return raw.filter((item): item is string => typeof item === 'string')
}

/**
 * Owns `user_membership` — the multi-source entitlement ledger across Stripe
 * Subscriptions, Stripe Prepaid Passes, RevenueCat mobile IAP, and admin grants.
 *
 * Every channel writes only its own `(userId, source, sourceRef)` row and then
 * reconciles the winning active entitlement into `user_flux` Capacitor via
 * `billing.syncCapacitor`, so channels never clobber one another.
 */
export function createMembershipService(
  db: Database,
  billing: Pick<BillingService, 'syncCapacitor'>,
) {
  async function listLiveRows(tx: MembershipTransaction, userId: string): Promise<UserMembership[]> {
    return tx
      .select()
      .from(schema.userMembership)
      .where(and(
        eq(schema.userMembership.userId, userId),
        isNull(schema.userMembership.deletedAt),
      ))
  }

  async function reconcileUserCapacitor(userId: string): Promise<CapacitorPeriod | null> {
    return billing.syncCapacitor(userId, async (tx): Promise<CapacitorPeriod | null> => {
      const now = new Date()
      const rows = await listLiveRows(tx ?? db, userId)
      const winner = selectWinningMembership(rows, now)
      if (!winner)
        return null

      return {
        quota: winner.quota,
        periodStart: winner.periodStart,
        expiresAt: winner.expiresAt,
      }
    })
  }

  async function upsertSourceRow(
    tx: MembershipTransaction,
    input: {
      userId: string
      source: MembershipSource
      sourceRef: string
      tier: string
      status: MembershipStatus
      quota: number
      periodStart: Date
      expiresAt: Date
      willRenew: boolean
      cancelAtPeriodEnd: boolean
      stripeCustomerId?: string | null
      stripePriceId?: string | null
      metadata?: Record<string, unknown>
    },
  ): Promise<UserMembership> {
    const now = new Date()
    const [existing] = await tx
      .select()
      .from(schema.userMembership)
      .where(and(
        eq(schema.userMembership.userId, input.userId),
        eq(schema.userMembership.source, input.source),
        eq(schema.userMembership.sourceRef, input.sourceRef),
        isNull(schema.userMembership.deletedAt),
      ))
      .limit(1)

    if (existing) {
      const [updated] = await tx
        .update(schema.userMembership)
        .set({
          tier: input.tier,
          status: input.status,
          quota: input.quota,
          periodStart: input.periodStart,
          expiresAt: input.expiresAt,
          willRenew: input.willRenew,
          cancelAtPeriodEnd: input.cancelAtPeriodEnd,
          stripeCustomerId: input.stripeCustomerId ?? existing.stripeCustomerId,
          stripePriceId: input.stripePriceId ?? existing.stripePriceId,
          metadata: input.metadata ?? existing.metadata,
          updatedAt: now,
        })
        .where(eq(schema.userMembership.id, existing.id))
        .returning()
      return updated!
    }

    const [inserted] = await tx
      .insert(schema.userMembership)
      .values({
        userId: input.userId,
        source: input.source,
        sourceRef: input.sourceRef,
        tier: input.tier,
        status: input.status,
        quota: input.quota,
        periodStart: input.periodStart,
        expiresAt: input.expiresAt,
        willRenew: input.willRenew,
        cancelAtPeriodEnd: input.cancelAtPeriodEnd,
        stripeCustomerId: input.stripeCustomerId ?? null,
        stripePriceId: input.stripePriceId ?? null,
        metadata: input.metadata ?? null,
      })
      .returning()
    return inserted!
  }

  /**
   * Grants or extends a prepaid pass inside an existing DB transaction
   * (typically the `payment_order` claim transaction). Idempotent on
   * `paymentOrderId` via `metadata.grantedOrderIds`.
   */
  async function grantPrepaidPassInTx(
    tx: MembershipTransaction,
    input: GrantPrepaidPassInput,
  ): Promise<{ granted: boolean, expiresAt: Date }> {
    const now = input.now ?? new Date()
    const durationMs = input.durationDays * DAY_MS

    const [existing] = await tx
      .select()
      .from(schema.userMembership)
      .where(and(
        eq(schema.userMembership.userId, input.userId),
        eq(schema.userMembership.source, 'stripe_pass'),
        eq(schema.userMembership.sourceRef, input.tier),
        isNull(schema.userMembership.deletedAt),
      ))
      .limit(1)

    if (existing) {
      const grantedOrderIds = readGrantedOrderIds(existing.metadata)
      if (grantedOrderIds.includes(input.paymentOrderId))
        return { granted: false, expiresAt: existing.expiresAt }

      const stillActive = existing.status === 'active' && existing.expiresAt > now
      const periodStart = stillActive ? existing.periodStart : now
      const baseExpiryMs = stillActive ? existing.expiresAt.getTime() : now.getTime()
      const expiresAt = new Date(baseExpiryMs + durationMs)

      await tx
        .update(schema.userMembership)
        .set({
          status: 'active',
          quota: input.quota,
          periodStart,
          expiresAt,
          willRenew: false,
          cancelAtPeriodEnd: false,
          stripeCustomerId: input.customerId ?? existing.stripeCustomerId,
          stripePriceId: input.stripePriceId,
          metadata: {
            ...existing.metadata,
            ...input.metadata,
            grantedOrderIds: [...grantedOrderIds, input.paymentOrderId],
            lastDurationDays: input.durationDays,
          },
          updatedAt: now,
        })
        .where(eq(schema.userMembership.id, existing.id))

      return { granted: true, expiresAt }
    }

    const expiresAt = new Date(now.getTime() + durationMs)
    await tx.insert(schema.userMembership).values({
      userId: input.userId,
      source: 'stripe_pass',
      sourceRef: input.tier,
      tier: input.tier,
      status: 'active',
      quota: input.quota,
      periodStart: now,
      expiresAt,
      willRenew: false,
      cancelAtPeriodEnd: false,
      stripeCustomerId: input.customerId ?? null,
      stripePriceId: input.stripePriceId,
      metadata: {
        ...input.metadata,
        grantedOrderIds: [input.paymentOrderId],
        lastDurationDays: input.durationDays,
      },
    })

    return { granted: true, expiresAt }
  }

  return {
    reconcileUserCapacitor,
    grantPrepaidPassInTx,

    async grantPrepaidPass(input: GrantPrepaidPassInput): Promise<{ granted: boolean, expiresAt: Date }> {
      const result = await db.transaction(tx => grantPrepaidPassInTx(tx, input))
      if (result.granted) {
        await reconcileUserCapacitor(input.userId)
        logger.withFields({
          userId: input.userId,
          tier: input.tier,
          durationDays: input.durationDays,
          expiresAt: result.expiresAt.toISOString(),
        }).log('Prepaid pass granted and Capacitor reconciled')
      }
      return result
    },

    async syncStripeSubscription(input: SyncStripeSubscriptionInput): Promise<CapacitorPeriod | null> {
      const willRenew = input.status === 'active' && !input.cancelAtPeriodEnd
      await db.transaction(async (tx) => {
        await upsertSourceRow(tx, {
          userId: input.userId,
          source: 'stripe_subscription',
          sourceRef: input.subscriptionId,
          tier: input.tier,
          status: input.status,
          quota: input.quota,
          periodStart: input.periodStart,
          expiresAt: input.expiresAt,
          willRenew,
          cancelAtPeriodEnd: input.cancelAtPeriodEnd,
          stripeCustomerId: input.customerId,
          stripePriceId: input.stripePriceId,
          metadata: input.metadata,
        })
      })
      const synced = await reconcileUserCapacitor(input.userId)
      logger.withFields({
        userId: input.userId,
        subscriptionId: input.subscriptionId,
        tier: input.tier,
        status: input.status,
        expiresAt: input.expiresAt.toISOString(),
      }).log('Stripe subscription synced and Capacitor reconciled')
      return synced
    },

    /**
     * Updates only the RevenueCat-sourced row and reconciles across all active
     * membership sources, so an empty RevenueCat response never expires a
     * Stripe subscription or Stripe prepaid pass.
     */
    async syncRevenuecatEntitlement(
      userId: string,
      entitlement: RevenuecatEntitlementSnapshot | null,
    ): Promise<CapacitorPeriod | null> {
      const now = new Date()
      await db.transaction(async (tx) => {
        if (entitlement) {
          await upsertSourceRow(tx, {
            userId,
            source: 'revenuecat',
            sourceRef: 'current',
            tier: entitlement.tier,
            status: 'active',
            quota: entitlement.quota,
            periodStart: entitlement.periodStart,
            expiresAt: entitlement.expiresAt,
            willRenew: entitlement.willRenew ?? true,
            cancelAtPeriodEnd: false,
            metadata: entitlement.metadata,
          })
          return
        }

        await tx
          .update(schema.userMembership)
          .set({
            status: 'expired',
            expiresAt: now,
            willRenew: false,
            updatedAt: now,
          })
          .where(and(
            eq(schema.userMembership.userId, userId),
            eq(schema.userMembership.source, 'revenuecat'),
            isNull(schema.userMembership.deletedAt),
          ))
      })

      return reconcileUserCapacitor(userId)
    },

    async getCurrentMembership(userId: string, now: Date = new Date()): Promise<CurrentMembership | null> {
      const rows = await listLiveRows(db, userId)
      const winner = selectWinningMembership(rows, now)
      return winner ? toCurrentMembership(winner) : null
    },

    async hasActiveStripeSubscription(userId: string, now: Date = new Date()): Promise<boolean> {
      const [row] = await db
        .select({ id: schema.userMembership.id })
        .from(schema.userMembership)
        .where(and(
          eq(schema.userMembership.userId, userId),
          eq(schema.userMembership.source, 'stripe_subscription'),
          eq(schema.userMembership.status, 'active'),
          gt(schema.userMembership.expiresAt, now),
          isNull(schema.userMembership.deletedAt),
        ))
        .limit(1)
      return Boolean(row)
    },

    /**
     * True when the user has a Stripe subscription that will auto-renew.
     * Prepaid passes do not auto-renew and never block account deletion.
     */
    async hasRenewingStripeSubscription(userId: string, now: Date = new Date()): Promise<boolean> {
      const [row] = await db
        .select({ id: schema.userMembership.id })
        .from(schema.userMembership)
        .where(and(
          eq(schema.userMembership.userId, userId),
          eq(schema.userMembership.source, 'stripe_subscription'),
          eq(schema.userMembership.status, 'active'),
          eq(schema.userMembership.willRenew, true),
          gt(schema.userMembership.expiresAt, now),
          isNull(schema.userMembership.deletedAt),
        ))
        .limit(1)
      return Boolean(row)
    },

    async findStripeCustomerId(userId: string): Promise<string | null> {
      const rows = await listLiveRows(db, userId)
      const match = rows.find(row => row.stripeCustomerId)
      return match?.stripeCustomerId ?? null
    },

    async deleteAllForUser(userId: string): Promise<void> {
      const now = new Date()
      await db
        .update(schema.userMembership)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(
          eq(schema.userMembership.userId, userId),
          isNull(schema.userMembership.deletedAt),
        ))
      logger.withFields({ userId }).log('Membership rows soft-deleted for user')
    },
  }
}

export type MembershipService = ReturnType<typeof createMembershipService>
