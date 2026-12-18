import type { SyncFeedService } from '../../services/domain/sync-feed'
import type { HonoEnv } from '../../types/hono'

import { createBadRequestError, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { safeParse } from 'valibot'

import { authGuard } from '../../middlewares/auth'
import { resolveSyncSurface } from '../../services/domain/sync-observability'
import { AIRI_CHAT_APP_SURFACE_HEADER } from '../openai/v1/analytics'
import { SyncChangesQuerySchema } from './schema'

/** The account change feed, mounted at `/api/v1/sync`. */
export function createSyncRoutes(syncFeedService: SyncFeedService) {
  return new Hono<HonoEnv>()
    .use('*', authGuard)
    .get('/changes', async (c) => {
      const user = c.get('user')!
      const query = safeParse(SyncChangesQuerySchema, c.req.query())
      if (!query.success)
        throw createBadRequestError('Invalid Request', 'INVALID_REQUEST', query.issues)
      const surface = resolveSyncSurface(c.req.header(AIRI_CHAT_APP_SURFACE_HEADER))
      return ok(c, await syncFeedService.readChanges(user.id, { ...query.output, surface }))
    })
}
