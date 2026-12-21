import { boolean, foreignKey, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

import { jsonValue } from '../../../libs/json-value'

/**
 * Describes the tables that `createFieldSyncStore` reads and writes. The
 * function only gives the compiler the column contract. Nothing calls it.
 * It is not a schema, so `drizzle-kit` does not read it.
 *
 * A feature declares its own tables in its own schema file. The tables need at
 * least these columns. The compiler rejects a table that misses one. A feature
 * can add columns and indexes. An added column must accept `null` or have a
 * default, because the store inserts a document row with only the two key columns.
 *
 * `name` has the type `string` on purpose, so the table name of a feature fits.
 */
function _describeTables(name: string) {
  const documents = pgTable(
    name,
    {
      ownerId: text('owner_id').notNull(),
      /** The client mints this id, so other data of the client can refer to it. */
      documentId: text('document_id').notNull(),
      /**
       * Counts the accepted writes to this document. Each field row stores the
       * value that this counter had when the field last changed.
       */
      revision: integer('revision').notNull().default(0),
      createdAt: timestamp('created_at').defaultNow().notNull(),
      updatedAt: timestamp('updated_at').defaultNow().notNull(),
      /** The row of a deleted document stays, so other devices remove the document. */
      deletedAt: timestamp('deleted_at'),
    },
    table => [primaryKey({ columns: [table.ownerId, table.documentId] })],
  )

  const fields = pgTable(
    `${name}_fields`,
    {
      ownerId: text('owner_id').notNull(),
      documentId: text('document_id').notNull(),
      /** The client encodes the location of a part in the document. The store does not read it. */
      key: text('key').notNull(),
      /**
       * The store does not read the value. A `null` value means that this
       * revision removed the part. The row stays, so a snapshot of an older
       * revision still knows that the part was absent from that point on.
       */
      value: jsonValue('value'),
      /**
       * `true` when `value` is a sealed credential: a JSON string that only the store opens. A store without
       * `secrets` never writes `true`.
       */
      secret: boolean('secret').notNull().default(false),
      /** The store never updates or deletes a row. Each push only inserts new rows. */
      revision: integer('revision').notNull(),
      updatedAt: timestamp('updated_at').defaultNow().notNull(),
    },
    table => [
      primaryKey({ columns: [table.ownerId, table.documentId, table.key, table.revision] }),
      foreignKey({
        columns: [table.ownerId, table.documentId],
        foreignColumns: [documents.ownerId, documents.documentId],
      }).onDelete('cascade'),
    ],
  )

  return { documents, fields }
}

export type FieldSyncTables = ReturnType<typeof _describeTables>

/** An optional table for keys that can never be written again in any document of their account. */
function _describeErasedKeys(name: string) {
  return pgTable(name, {
    ownerId: text('owner_id').notNull(),
    key: text('key').notNull(),
  }, table => [primaryKey({ columns: [table.ownerId, table.key] })])
}

export type FieldSyncErasedKeys = ReturnType<typeof _describeErasedKeys>

/** Each member of a merged group has one key per account. */
function _describeMergedKeys(name: string) {
  return pgTable(name, {
    ownerId: text('owner_id').notNull(),
    key: text('key').notNull(),
    groupKey: text('group_key').notNull(),
  }, table => [primaryKey({ columns: [table.ownerId, table.key] })])
}

export type FieldSyncMergedKeys = ReturnType<typeof _describeMergedKeys>
