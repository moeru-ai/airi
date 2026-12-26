import { boolean, foreignKey, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'

import { jsonValue } from '../libs/json-value'

/** Erased keys follow the owner across card moves. An offline device can hold a key longer than a snapshot survives. */
export const characterMemoryErasures = pgTable(
  'character_memory_erasures',
  {
    ownerId: text('owner_id').notNull(),
    key: text('key').notNull(),
  },
  table => [
    primaryKey({ name: 'character_memory_erasures_pk', columns: [table.ownerId, table.key] }),
  ],
)

/** A pause survives history cleanup and a separate removal batch before a merge. */
export const characterMemoryPauses = pgTable(
  'character_memory_pauses',
  {
    ownerId: text('owner_id').notNull(),
    key: text('key').notNull(),
  },
  table => [
    primaryKey({ name: 'character_memory_pauses_pk', columns: [table.ownerId, table.key] }),
  ],
)

/** All keys of one merged fact share a group even after the original field revisions expire. */
export const characterMemoryMerges = pgTable(
  'character_memory_merges',
  {
    ownerId: text('owner_id').notNull(),
    key: text('key').notNull(),
    groupKey: text('group_key').notNull(),
  },
  table => [
    primaryKey({ name: 'character_memory_merges_pk', columns: [table.ownerId, table.key] }),
    index('character_memory_merges_group_idx').on(table.ownerId, table.groupKey),
  ],
)

/**
 * The long-term memories of a user, synchronized between devices.
 *
 * The tables follow the contract of `createFieldSyncStore`. One document holds
 * the memories of one character card, and its id is the card id. The document
 * `~general` holds the memories that belong to no card. One field is one memory.
 */
export const characterMemories = pgTable(
  'character_memories',
  {
    ownerId: text('owner_id').notNull(),
    /** The card id, or `~general`. */
    documentId: text('document_id').notNull(),
    revision: integer('revision').notNull().default(0),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  table => [
    primaryKey({ name: 'character_memories_pk', columns: [table.ownerId, table.documentId] }),
  ],
)

/** One row for each change to a memory. The key is `/<memory id>`. A `null` value means that the revision removed it. */
export const characterMemoryFields = pgTable(
  'character_memories_fields',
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
    primaryKey({ name: 'character_memories_fields_pk', columns: [table.ownerId, table.documentId, table.key, table.revision] }),
    foreignKey({
      // The generated name exceeds the 63-character limit of PostgreSQL identifiers.
      name: 'character_memories_fields_document_fk',
      columns: [table.ownerId, table.documentId],
      foreignColumns: [characterMemories.ownerId, characterMemories.documentId],
    }).onDelete('cascade'),
  ],
)
