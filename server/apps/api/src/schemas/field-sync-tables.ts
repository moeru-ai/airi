import type { AnyPgColumn } from 'drizzle-orm/pg-core'

import { boolean, foreignKey, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

import { jsonValue } from '../libs/json-value'
import { marketDocumentColumns } from './market-source'

function documentColumns() {
  return {
    ownerId: text('owner_id').notNull(),
    documentId: text('document_id').notNull(),
    revision: integer('revision').notNull().default(0),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
  }
}

/** One row for each change of a field. A `null` value means that the revision removed it. */
function fieldsTableOf(name: string, documents: { ownerId: AnyPgColumn, documentId: AnyPgColumn }) {
  return pgTable(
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
}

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
    documentColumns(),
    table => [
      primaryKey({ name: `${name}_pk`, columns: [table.ownerId, table.documentId] }),
    ],
  )
  return { documents, fields: fieldsTableOf(name, documents) }
}

/**
 * {@link defineFieldSyncTables} for a kind whose documents can come from the market, for example a voice. The
 * documents table also has the columns of `marketDocumentColumns`, and an index that finds the documents of an item.
 */
export function defineMarketFieldSyncTables<Name extends string>(name: Name) {
  const documents = pgTable(
    name,
    { ...documentColumns(), ...marketDocumentColumns() },
    table => [
      primaryKey({ name: `${name}_pk`, columns: [table.ownerId, table.documentId] }),
      index(`${name}_market_item_idx`).on(table.marketItemId, table.ownerId, table.documentId),
    ],
  )
  return { documents, fields: fieldsTableOf(name, documents) }
}
