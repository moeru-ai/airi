import type { createFeedbackService } from '../services/domain/feedback'
import type { HonoEnv } from '../types/hono'

import { createBadRequestError, created, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { safeParse } from 'valibot'

import { authGuard } from '../middlewares/auth'
import { rateLimiter } from '../middlewares/rate-limit'
import { FeedbackSchema, ScreenshotSchema } from '../services/domain/feedback'

/** Accept private feedback for the authenticated account and return only a receipt. */
export function createFeedbackRoutes(service: ReturnType<typeof createFeedbackService>) {
  return new Hono<HonoEnv>()
    .post('/screenshots', authGuard, rateLimiter({ max: 5, windowSec: 60, routeLabel: 'feedback-screenshot' }), async (c) => {
      if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
        throw createBadRequestError('Feedback requires JSON')
      const parsed = safeParse(ScreenshotSchema, await c.req.json().catch(() => null))
      if (!parsed.success)
        throw createBadRequestError('Invalid screenshot metadata')
      const result = await service.reserve(c.get('user')!.id, parsed.output)
      return result.isNew ? created(c, result.reservation) : ok(c, result.reservation)
    })
    .post('/', authGuard, rateLimiter({ max: 5, windowSec: 60, routeLabel: 'feedback' }), async (c) => {
      if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
        throw createBadRequestError('Feedback requires JSON')
      const parsed = safeParse(FeedbackSchema, await c.req.json().catch(() => null))
      if (!parsed.success)
        throw createBadRequestError('Invalid feedback')
      const result = await service.submit(c.get('user')!.id, parsed.output)
      return result.isNew ? created(c, result.receipt) : ok(c, result.receipt)
    })
}
