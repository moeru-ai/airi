import { array, literal, maxLength, minLength, object, optional, pipe, string, union, variant } from 'valibot'

const ChatTypeSchema = union([
  literal('private'),
  literal('bot'),
  literal('group'),
  literal('channel'),
])

const ChatMemberSchema = variant('type', [
  object({ type: literal('user'), userId: pipe(string(), minLength(1)) }),
  object({ type: literal('character'), characterId: pipe(string(), minLength(1)) }),
  object({ type: literal('bot'), characterId: pipe(string(), minLength(1)) }),
])

export const CreateChatSchema = object({
  id: optional(pipe(string(), minLength(1), maxLength(30))),
  type: optional(ChatTypeSchema),
  title: optional(string()),
  members: optional(array(ChatMemberSchema)),
})

export const UpdateChatSchema = object({
  title: optional(string()),
})

export const AddMemberSchema = ChatMemberSchema
