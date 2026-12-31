import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'

import { sql } from 'drizzle-orm'
import { bigint, boolean, check, index, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

import { nanoid } from '../utils/id'

export const MEMBERSHIP_SOURCES = ['stripe_subscription', 'stripe_pass', 'revenuecat', 'admin_grant'] as const
export type MembershipSource = (typeof MEMBERSHIP_SOURCES)[number]

export const MEMBERSHIP_STATUSES = ['active', 'canceled', 'expired', 'past_due'] as const
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number]

// NOTICE: bare userId is intentional — no FK to user.id. better-auth hard-deletes
// the user row; a cascade would wipe these soft-delete archive rows kept for
// billing audit. See `server/apps/api/docs/ai-context/account-deletion.md`.
export const userMembership = pgTable('user_membership', {
  id: text('id').primaryKey().$defaultFn(() => nanoid()),
  userId: text('user_id').notNull(),
  source: text('source').$type<MembershipSource>().notNull(),
  /** Source-scoped identity: Stripe subscription id, pass tier key, or 'current' for RevenueCat. */
  sourceRef: text('source_ref').notNull(),
  tier: text('tier').notNull(),
  status: text('status').$type<MembershipStatus>().notNull(),
  /** Monthly (or per-cycle) Capacitor Flux quota granted by this membership. */
  quota: bigint('quota', { mode: 'number' }).notNull(),
  periodStart: timestamp('period_start').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  willRenew: boolean('will_renew').notNull().default(false),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  stripeCustomerId: text('stripe_customer_id'),
  stripePriceId: text('stripe_price_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  deletedAt: timestamp('deleted_at'),
}, table => [
  uniqueIndex('user_membership_user_source_ref_uidx')
    .on(table.userId, table.source, table.sourceRef)
    .where(sql`deleted_at IS NULL`),
  index('user_membership_user_id_idx').on(table.userId),
  check('user_membership_quota_positive', sql`${table.quota} > 0`),
])

export type UserMembership = InferSelectModel<typeof userMembership>
export type NewUserMembership = InferInsertModel<typeof userMembership>
