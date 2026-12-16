import type { CharacterMemoryService } from '../../services/domain/character-memories'
import type { HonoEnv } from '../../types/hono'

import { createNotFoundError, noContent, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'

import { authGuard } from '../../middlewares/auth'
import { parseDeleteRevision, parseDocumentId, parseHistoryQuery, parsePushRequest, parseRevisionParam, readJsonBody } from '../../services/domain/field-sync'

export function createCharacterMemoryRoutes(characterMemoryService: CharacterMemoryService) {
  return new Hono<HonoEnv>()
    .use('*', authGuard)

    .get('/', async (c) => {
      const user = c.get('user')!
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: the document sync client reads { documents }.
      return c.json(await characterMemoryService.list(user.id))
    })

    .put('/:id', async (c) => {
      const user = c.get('user')!
      const fields = parsePushRequest(await readJsonBody(c.req))
      return ok(c, await characterMemoryService.push(user.id, parseDocumentId(c.req.param('id')), fields))
    })

    .delete('/:id', async (c) => {
      const user = c.get('user')!
      await characterMemoryService.remove(user.id, parseDocumentId(c.req.param('id')), parseDeleteRevision(c.req.query()))
      return noContent(c)
    })

    .get('/:id/history', async (c) => {
      const user = c.get('user')!
      const { before, limit } = parseHistoryQuery(c.req.query())
      const history = await characterMemoryService.history(user.id, parseDocumentId(c.req.param('id')), { before, limit })
      if (history === null)
        throw createNotFoundError('Memory Document Not Found')
      // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: the document sync client reads { history }.
      return c.json({ history })
    })

    .get('/:id/history/:revision', async (c) => {
      const user = c.get('user')!
      const revision = parseRevisionParam(c.req.param('revision'))
      const snapshot = await characterMemoryService.snapshot(user.id, parseDocumentId(c.req.param('id')), revision)
      if (snapshot === null)
        throw createNotFoundError('Memory Revision Not Found')
      return ok(c, snapshot)
    })
}
