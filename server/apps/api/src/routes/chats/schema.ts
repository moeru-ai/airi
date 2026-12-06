import type { InferOutput } from 'valibot'

import { MediaIdsSchema } from '@proj-airi/server-sdk-shared'
import { array, check, isoTimestamp, literal, maxLength, minLength, object, optional, pipe, string, union } from 'valibot'

const ChatTypeSchema = union([
  literal('private'),
  literal('bot'),
  literal('group'),
  literal('channel'),
])

const ChatMemberTypeSchema = union([
  literal('user'),
  literal('character'),
  literal('bot'),
])

// TODO: Encode member invariants directly in schema:
// - type === 'user' requires userId
// - non-user member types require characterId
export const CreateChatSchema = object({
  id: optional(pipe(string(), minLength(1), maxLength(30))),
  type: optional(ChatTypeSchema),
  title: optional(string()),
  members: optional(array(object({
    type: ChatMemberTypeSchema,
    userId: optional(string()),
    characterId: optional(string()),
  }))),
})

/**
 * A batch of chats with their messages. Each chat and each message carries its own time.
 * See `server/docs/ai/adr/2026-12-06-chat-batch-write.md`.
 */
export const BatchWriteChatsSchema = pipe(
  object({
    chats: pipe(
      array(object({
        id: pipe(string(), minLength(1), maxLength(30)),
        title: optional(string()),
        createdAt: pipe(string(), isoTimestamp()),
        updatedAt: pipe(string(), isoTimestamp()),
        characterId: optional(pipe(string(), minLength(1))),
        messages: array(object({
          id: pipe(string(), minLength(1), maxLength(64)),
          role: union([literal('user'), literal('assistant')]),
          content: string(),
          mediaIds: optional(MediaIdsSchema),
          createdAt: pipe(string(), isoTimestamp()),
        })),
      })),
      minLength(1),
      maxLength(50),
    ),
  }),
  check(input => input.chats.reduce((count, chat) => count + chat.messages.length, 0) <= 5000, 'A request holds at most 5000 messages'),
)

export type BatchWriteChatsInput = InferOutput<typeof BatchWriteChatsSchema>

export const UpdateChatSchema = object({
  title: optional(string()),
})

// TODO: Promote the same discriminated validation rules to AddMemberSchema so invalid combinations fail as 4xx at the HTTP boundary.
export const AddMemberSchema = object({
  type: ChatMemberTypeSchema,
  userId: optional(string()),
  characterId: optional(string()),
})
