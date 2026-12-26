import type { AccountFileService } from '../../services/domain/account-files'
import type { HonoEnv } from '../../types/hono'

import { noContent, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'

import { authGuard } from '../../middlewares/auth'
import { AccountFileIdSchema, DeleteAccountFileQuerySchema, RenameAccountFileSchema, ReserveAccountFileUploadSchema } from '../../services/domain/account-files'
import { parseDisplayModelInput as parseInput } from '../../services/domain/display-models'
import { readJsonBody } from '../../services/domain/field-sync'

/**
 * The file directory of an account, mounted at `/api/v1/files`. The change feed lists the files as the `file`
 * category, so these routes only write and sign downloads.
 */
export function createAccountFileRoutes(service: AccountFileService) {
  return new Hono<HonoEnv>()
    .use('*', authGuard)

    .post('/uploads', async (c) => {
      const input = parseInput(ReserveAccountFileUploadSchema, await readJsonBody(c.req))
      return ok(c, await service.reserveUpload(c.get('user')!.id, input))
    })

    .post('/uploads/:uploadId/complete', async (c) => {
      return ok(c, await service.completeUpload(c.get('user')!.id, c.req.param('uploadId')))
    })

    .post('/:id/download', async (c) => {
      const id = parseInput(AccountFileIdSchema, c.req.param('id'))
      return ok(c, await service.createDownload(c.get('user')!.id, id))
    })

    .patch('/:id', async (c) => {
      const id = parseInput(AccountFileIdSchema, c.req.param('id'))
      const input = parseInput(RenameAccountFileSchema, await readJsonBody(c.req))
      return ok(c, await service.rename(c.get('user')!.id, id, input.name, input.revision))
    })

    .delete('/:id', async (c) => {
      const id = parseInput(AccountFileIdSchema, c.req.param('id'))
      const { revision } = parseInput(DeleteAccountFileQuerySchema, c.req.query())
      await service.remove(c.get('user')!.id, id, revision)
      return noContent(c)
    })
}
