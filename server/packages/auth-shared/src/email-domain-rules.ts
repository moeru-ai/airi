import { pgTable, text, timestamp } from 'drizzle-orm/pg-core'

export type EmailDomainRuleAction = 'allow' | 'block'

/**
 * Operator-managed email domain overrides checked during user registration
 * before the bundled disposable-email blocklist.
 */
export const emailDomainRule = pgTable('email_domain_rules', {
  domain: text('domain').primaryKey(),
  action: text('action').notNull(),
  note: text('note').default('').notNull(),
  updatedBy: text('updated_by').default('').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
})
