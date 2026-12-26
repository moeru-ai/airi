import { boolean, foreignKey, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

import { jsonValue } from '../libs/json-value'

/**
 * Declares the two tables of one field-sync kind of data, with the columns that `createFieldSyncStore` needs.
 *
 * Use when:
 * - A new kind of synced document needs no columns beyond the store contract.
 *
 * Expects:
 * - `name` in snake case. The constraint names use it, so they stay under the 63-character limit of PostgreSQL.
 */
export function defineFieldSyncTables<Name extends string>(name: Name) {
  const documents = pgTable(
    name,
    {
      ownerId: text('owner_id').notNull(),
      documentId: text('document_id').notNull(),
      revision: integer('revision').notNull().default(0),
      createdAt: timestamp('created_at').defaultNow().notNull(),
      updatedAt: timestamp('updated_at').defaultNow().notNull(),
      deletedAt: timestamp('deleted_at'),
    },
    table => [
      primaryKey({ name: `${name}_pk`, columns: [table.ownerId, table.documentId] }),
    ],
  )

  /** One row for each change of a field. A `null` value means that the revision removed it. */
  const fields = pgTable(
    `${name}_fields`,
    {
      ownerId: text('owner_id').notNull(),
      documentId: text('document_id').notNull(),
      key: text('key').notNull(),
      value: jsonValue('value'),
      /** `true` when `value` is a sealed credential. See `services/domain/field-sync/tables.ts`. */
      secret: boolean('secret').notNull().default(false),
      revision: integer('revision').notNull(),
      updatedAt: timestamp('updated_at').defaultNow().notNull(),
    },
    table => [
      primaryKey({ name: `${name}_fields_pk`, columns: [table.ownerId, table.documentId, table.key, table.revision] }),
      foreignKey({
        name: `${name}_fields_document_fk`,
        columns: [table.ownerId, table.documentId],
        foreignColumns: [documents.ownerId, documents.documentId],
      }).onDelete('cascade'),
    ],
  )

  return { documents, fields }
}
