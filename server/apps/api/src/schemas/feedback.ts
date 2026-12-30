import { user } from '@proj-airi/auth-shared'
import { index, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'

export const appFeedback = pgTable('app_feedback', {
  ownerId: text('owner_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  requestId: uuid('request_id').notNull(),
  message: text('message').notNull(),
  appVersion: text('app_version').notNull(),
  screenshotKey: text('screenshot_key'),
  screenshotSha256: text('screenshot_sha256'),
  screenshotSize: integer('screenshot_size'),
  screenshotType: text('screenshot_type'),
  status: text('status').notNull().default('pending'),
  internalNote: text('internal_note').notNull().default(''),
  revision: integer('revision').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, table => [primaryKey({ columns: [table.ownerId, table.requestId] }), index('app_feedback_created_idx').on(table.createdAt, table.ownerId, table.requestId)])
