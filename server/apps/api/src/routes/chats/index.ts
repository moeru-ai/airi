import type { ChatService } from '../../services/domain/chats'
import type { HonoEnv } from '../../types/hono'

import { createBadRequestError, created, ok } from '@proj-airi/backend-shared/http'
import { BatchWriteChatsRequestSchema } from '@proj-airi/server-sdk-shared'
import { Hono } from 'hono'
import { safeParse } from 'valibot'

import { authGuard } from '../../middlewares/auth'
import { rateLimiter } from '../../middlewares/rate-limit'
import { AddMemberSchema, CreateChatSchema, UpdateChatSchema } from './schema'

export function createChatRoutes(chatService: ChatService) {
  return new Hono<HonoEnv>()
    .use('*', authGuard)
    .post('/', async (c) => {
      const user = c.get('user')!
      const body = await c.req.json()
      const result = safeParse(CreateChatSchema, body)
      if (!result.success)
        throw createBadRequestError('Invalid Request', 'INVALID_REQUEST', result.issues)
      const chat = await chatService.createChat(user.id, result.output)
      return created(c, chat)
    })
    .post('/batch', async (c) => {
      const user = c.get('user')!
      const result = safeParse(BatchWriteChatsRequestSchema, await c.req.json())
      if (!result.success)
        throw createBadRequestError('Invalid Request', 'INVALID_REQUEST', result.issues)
      return ok(c, await chatService.batchWriteChats(user.id, result.output.chats))
    })
    .get('/', async (c) => {
      const user = c.get('user')!
      const chats = await chatService.listChats(user.id)
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: clients read { chats }.
      return c.json({ chats })
    })
    .get('/:id', async (c) => {
      const user = c.get('user')!
      const chat = await chatService.getChat(user.id, c.req.param('id'))
      return ok(c, chat)
    })
    .patch('/:id', async (c) => {
      const user = c.get('user')!
      const body = await c.req.json()
      const result = safeParse(UpdateChatSchema, body)
      if (!result.success)
        throw createBadRequestError('Invalid Request', 'INVALID_REQUEST', result.issues)
      const updated = await chatService.updateChat(user.id, c.req.param('id'), result.output)
      return ok(c, updated)
    })
    .delete('/:id', async (c) => {
      const user = c.get('user')!
      const deleted = await chatService.deleteChat(user.id, c.req.param('id'))
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: clients read the deleted chat.
      return c.json(deleted)
    })
    .post('/:id/members', rateLimiter({ max: 30, windowSec: 60, routeLabel: 'chats.members' }), async (c) => {
      const user = c.get('user')!
      const body = await c.req.json()
      const result = safeParse(AddMemberSchema, body)
      if (!result.success)
        throw createBadRequestError('Invalid Request', 'INVALID_REQUEST', result.issues)
      const added = await chatService.addMember(user.id, c.req.param('id'), result.output)
      return ok(c, added)
    })
    .delete('/:id/members/:memberId', async (c) => {
      const user = c.get('user')!
      const removed = await chatService.removeMember(user.id, c.req.param('id'), c.req.param('memberId'))
      return ok(c, removed)
    })
}
