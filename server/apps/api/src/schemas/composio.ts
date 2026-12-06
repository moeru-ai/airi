import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'

import { user } from '@proj-airi/auth-shared'
import { relations } from 'drizzle-orm'
import { pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

import { nanoid } from '../utils/id'

// NOTICE: bare ownerId is intentional — no FK to user.id. better-auth hard-deletes
// the user row; a cascade would wipe soft-deleted archive rows.
// See `server/apps/api/docs/ai-context/account-deletion.md`.
export const userComposioSettings = pgTable(
  'user_composio_settings',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),
    ownerId: text('owner_id').notNull(),
    config: text('config').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  table => [
    uniqueIndex('user_composio_settings_owner_uidx').on(table.ownerId),
  ],
)

export type UserComposioSettings = InferSelectModel<typeof userComposioSettings>
export type NewUserComposioSettings = InferInsertModel<typeof userComposioSettings>

export const userComposioSettingsRelations = relations(
  userComposioSettings,
  ({ one }) => ({
    owner: one(user, {
      fields: [userComposioSettings.ownerId],
      references: [user.id],
    }),
  }),
)
