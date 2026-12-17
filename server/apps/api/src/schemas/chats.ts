import type { InferInsertModel, InferSelectModel } from 'drizzle-orm'

import { sql } from 'drizzle-orm'
import { index, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

import { nanoid } from '../utils/id'

export const media = pgTable(
  'media',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),
    url: text('url').notNull(),
    mimeType: text('mime_type').notNull(),
    size: integer('size').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
)

export const stickers = pgTable(
  'stickers',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),
    url: text('url').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
)

export const stickerPacks = pgTable(
  'sticker_packs',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),
    name: text('name').notNull(),
    description: text('description').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
)

type ChatType = 'private' | 'bot' | 'group' | 'channel'
type ChatMemberType = 'user' | 'character' | 'bot'

export const chats = pgTable(
  'chats',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),

    type: text('type').notNull().$type<ChatType>(),
    title: text('title'),
    /** When the owner pinned the chat. */
    pinnedAt: timestamp('pinned_at'),
    /** When the owner archived the chat. */
    archivedAt: timestamp('archived_at'),
    /** Data that only the client reads. No server rule reads a key of it. */
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),

    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
    /**
     * The character card whose deletion deleted this chat. A restore of the card restores the chats with its id,
     * and not the chats that the user deleted alone.
     */
    deletedWithCardId: text('deleted_with_card_id'),
  },
)

export type Chat = InferSelectModel<typeof chats>
export type NewChat = InferInsertModel<typeof chats>

export const chatMembers = pgTable(
  'chat_members',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),
    chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
    memberType: text('member_type').notNull().$type<ChatMemberType>(),
    userId: text('user_id'),
    characterId: text('character_id'),
    /** Highest message `seq` lazily backfilled into `account_changes` after joining an existing chat. */
    backfillAfterSeq: integer('backfill_after_seq'),
    /** Upper `seq` bound of that lazy history backfill, frozen at join time; `null` once complete. */
    backfillUpToSeq: integer('backfill_up_to_seq'),
  },
  table => [
    index('chat_members_user_id_member_type_chat_id_idx').on(table.userId, table.memberType, table.chatId),
    index('chat_members_chat_id_member_type_user_id_idx').on(table.chatId, table.memberType, table.userId),
  ],
)

export const messages = pgTable(
  'messages',
  {
    id: text('id').primaryKey().$defaultFn(() => nanoid()),

    chatId: text('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
    senderId: text('sender_id'),
    role: text('role').notNull(),
    seq: integer('seq'),

    content: text('content').notNull(),
    mediaIds: text('media_ids').array().notNull(),
    stickerIds: text('sticker_ids').array().notNull(),

    replyToMessageId: text('reply_message_id'),
    forwardFromMessageId: text('forward_from_message_id'),
    /** The content that plain text cannot hold. The server does not read it. */
    extra: jsonb('extra').$type<Record<string, unknown>>(),

    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
  },
  table => [
    index('messages_chat_id_seq_idx').on(table.chatId, table.seq),
    index('messages_chat_id_seq_active_idx')
      .on(table.chatId, table.seq)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export type Message = InferSelectModel<typeof messages>
export type NewMessage = InferInsertModel<typeof messages>
