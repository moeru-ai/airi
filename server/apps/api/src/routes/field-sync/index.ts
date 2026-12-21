import type { FieldSyncStore } from '../../services/domain/field-sync'
import type { HonoEnv } from '../../types/hono'

import { createConflictError, createNotFoundError, list, noContent, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'

import { authGuard } from '../../middlewares/auth'
import { parseDeleteRevision, parseDocumentId, parseHistoryQuery, parsePushRequest, parseRevisionParam, readJsonBody } from '../../services/domain/field-sync'

/** Protocol 3 clients check merged IDs against the erasure list before creating conflict copies. */
export function supportsMemoryLifecycle(request: { header: (name: string) => string | undefined }) {
  return request.header('X-AIRI-Memory-Protocol') === '3'
}

/**
 * The routes of one field-sync kind of data: the full list, a push, a deletion, the history, and a past revision.
 *
 * Use when:
 * - A kind of data stores its documents with `createFieldSyncStore`. Each kind has the same routes.
 */
export function createFieldSyncRoutes(store: FieldSyncStore, documentName: string) {
  const app = new Hono<HonoEnv>()
    .use('*', authGuard)

  const erasures = store.erasures
  if (erasures) {
    app.use('/erasures', async (c, next) => {
      if ((c.req.method === 'POST' || c.req.method === 'GET') && !supportsMemoryLifecycle(c.req))
        throw createConflictError('Update the client to sync memory changes', { code: 'MEMORY_PROTOCOL_REQUIRED' })
      await next()
    })
    app.get('/erasures', async c => list(c, await erasures.list(c.get('user')!.id)))
    app.post('/erasures', async (c) => {
      await erasures.erase(c.get('user')!.id, await readJsonBody(c.req))
      return noContent(c)
    })
  }

  return app
    .get('/', async (c) => {
      const user = c.get('user')!
      const result = await store.list(user.id)
      if (erasures && !supportsMemoryLifecycle(c.req))
        await erasures.checkLegacyRead(user.id)
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: the document sync client reads { documents }.
      return c.json(result)
    })

    .put('/:id', async (c) => {
      const user = c.get('user')!
      const fields = parsePushRequest(await readJsonBody(c.req))
      return ok(c, await store.push(user.id, parseDocumentId(c.req.param('id')), fields, !supportsMemoryLifecycle(c.req)))
    })

    .delete('/:id', async (c) => {
      const user = c.get('user')!
      await store.remove(user.id, parseDocumentId(c.req.param('id')), parseDeleteRevision(c.req.query()), !supportsMemoryLifecycle(c.req))
      return noContent(c)
    })

    .get('/:id/history', async (c) => {
      const user = c.get('user')!
      const { before, limit } = parseHistoryQuery(c.req.query())
      const history = await store.history(user.id, parseDocumentId(c.req.param('id')), { before, limit })
      if (erasures && !supportsMemoryLifecycle(c.req))
        await erasures.checkLegacyRead(user.id)
      if (history === null)
        throw createNotFoundError(`${documentName} Not Found`)
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: the document sync client reads { history }.
      return c.json({ history })
    })

    .get('/:id/history/:revision', async (c) => {
      const user = c.get('user')!
      const revision = parseRevisionParam(c.req.param('revision'))
      const snapshot = await store.snapshot(user.id, parseDocumentId(c.req.param('id')), revision)
      if (erasures && !supportsMemoryLifecycle(c.req))
        await erasures.checkLegacyRead(user.id)
      if (snapshot === null)
        throw createNotFoundError(`${documentName} Revision Not Found`)
      return ok(c, snapshot)
    })
}
