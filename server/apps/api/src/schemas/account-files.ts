import type { InferSelectModel } from 'drizzle-orm'

import { accountFileKinds } from '@proj-airi/server-sdk-shared'
import { bigint, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

import { marketDirectoryColumns } from './market-source'

/**
 * The file directory of an account: backgrounds, stage backdrops, stickers, and MMD motions. The bytes live in object
 * storage. A row is pending until its upload passes verification, and only ready rows reach other devices.
 * See `server/docs/ai/adr/2026-12-18-account-documents-and-files.md`.
 */
export const accountFiles = pgTable(
  'account_files',
  {
    id: text('id').notNull(),
    ownerId: text('owner_id').notNull(),
    kind: text('kind', { enum: accountFileKinds }).notNull(),
    name: text('name').notNull(),
    contentType: text('content_type').notNull(),
    byteSize: bigint('byte_size', { mode: 'number' }).notNull(),
    sha256: text('sha256').notNull(),
    // Null until an upload completes and passes verification.
    objectKey: text('object_key'),
    status: text('status', { enum: ['pending', 'ready'] }).notNull().default('pending'),
    // A file that the user got from the market keeps its bytes on the market.
    ...marketDirectoryColumns(),
    revision: integer('revision').notNull().default(0),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  table => [
    primaryKey({ name: 'account_files_pk', columns: [table.ownerId, table.id] }),
    index('account_files_market_item_idx').on(table.marketItemId, table.ownerId, table.id),
  ],
)

export type AccountFileRow = InferSelectModel<typeof accountFiles>
