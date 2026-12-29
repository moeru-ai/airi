import type { SyncFeedService } from '../../services/domain/sync-feed'
import type { HonoEnv } from '../../types/hono'

import { createBadRequestError, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { safeParse } from 'valibot'

import { authGuard } from '../../middlewares/auth'
import { supportsMemoryLifecycle } from '../field-sync'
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
      return ok(c, await syncFeedService.readChanges(user.id, { ...query.output, legacyMemoryClient: !supportsMemoryLifecycle(c.req) }))
    })
}
