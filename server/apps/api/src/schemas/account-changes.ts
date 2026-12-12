import { bigint, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core'

/**
 * The change sequence of each account. A sync write locks the row of its account and takes the next numbers,
 * so two writes of one account commit in the order of their numbers.
 * See `server/docs/ai/adr/2026-12-06-account-change-feed.md`.
 */
export const accountSyncCursors = pgTable(
  'account_sync_cursors',
  {
    ownerId: text('owner_id').primaryKey(),
    /** The highest sequence number that the account has given out. */
    cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
    /** When the items from before the change feed got their change rows. `null` means that the account has none yet. */
    backfilledAt: timestamp('backfilled_at'),
  },
)

/**
 * One row for each synced item of an account, with the number of its last change.
 * A row names an item and holds no content. The feed reads the content from the domain tables.
 */
export const accountChanges = pgTable(
  'account_changes',
  {
    ownerId: text('owner_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    category: text('category').notNull(),
    entityId: text('entity_id').notNull(),
    /** The chat of a message. Other categories leave it empty. */
    parentId: text('parent_id'),
  },
  table => [
    primaryKey({ columns: [table.ownerId, table.seq] }),
    uniqueIndex('account_changes_owner_category_entity_idx').on(table.ownerId, table.category, table.entityId),
  ],
)
