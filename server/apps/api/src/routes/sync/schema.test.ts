import { BatchWriteChatsRequestSchema } from '@proj-airi/server-sdk-shared'
import { parse, safeParse } from 'valibot'
import { describe, expect, it } from 'vitest'

import { CreateChatSchema } from '../chats/schema'
import { SyncChangesQuerySchema } from './schema'

describe('sync request schemas', () => {
  it('reads the query of the change feed, and reports an unknown category as invalid input', () => {
    expect(safeParse(SyncChangesQuerySchema, { since: '12', limit: '50', categories: 'chat,message' }).output).toEqual({ since: 12, limit: 50, categories: ['chat', 'message'] })
    expect(safeParse(SyncChangesQuerySchema, {}).output).toEqual({ since: 0 })
    // The route answers 400 for a failed parse. A thrown error would be a 500.
    expect(safeParse(SyncChangesQuerySchema, { categories: 'unknown' }).success).toBe(false)
    expect(safeParse(SyncChangesQuerySchema, { since: '-1' }).success).toBe(false)
  })

  it('takes the deletion of a message with its id only', () => {
    const parsed = parse(BatchWriteChatsRequestSchema, { chats: [{ id: 'c1', messages: [{ id: 'm1', deleted: true }, { id: 'm2', role: 'user', content: 'Hello' }] }] })

    expect(parsed.chats[0].messages).toEqual([{ id: 'm1', deleted: true }, { id: 'm2', role: 'user', content: 'Hello' }])
    expect(safeParse(BatchWriteChatsRequestSchema, { chats: [{ id: 'c1', messages: [{ id: 'm3' }] }] }).success).toBe(false)
  })

  it('limits the members of a new chat', () => {
    const members = (count: number) => Array.from({ length: count }, (_, index) => ({ type: 'user', userId: `user-${index}` }))

    expect(safeParse(CreateChatSchema, { members: members(49) }).success).toBe(true)
    expect(safeParse(CreateChatSchema, { members: members(50) }).success).toBe(false)
  })
})
