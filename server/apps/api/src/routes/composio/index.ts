import type { RateLimitMetrics } from '../../otel'
import type { ComposioService } from '../../services/domain/composio'
import type { HonoEnv } from '../../types/hono'

import { createBadRequestError, created, noContent, ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { safeParse } from 'valibot'

import { authGuard } from '../../middlewares/auth'
import { rateLimiter } from '../../middlewares/rate-limit'
import {
  ExecuteToolBodySchema,
  InitiateConnectionBodySchema,
  ListToolkitsQuerySchema,
  SearchToolsBodySchema,
  UpsertComposioSettingsBodySchema,
} from './schema'

export function createComposioRoutes(
  composioService: ComposioService,
  rateLimitMetrics: RateLimitMetrics | null = null,
) {
  const connectLimiter = rateLimiter({
    max: 30,
    windowSec: 60,
    metrics: rateLimitMetrics,
    routeLabel: 'composio.connections',
  })

  const toolLimiter = rateLimiter({
    max: 120,
    windowSec: 60,
    metrics: rateLimitMetrics,
    routeLabel: 'composio.tools',
  })

  return new Hono<HonoEnv>()
    .use('*', authGuard)

    .get('/status', (c) => {
      return ok(c, composioService.getStatus())
    })

    .get('/toolkits', async (c) => {
      const user = c.get('user')!
      const queryResult = safeParse(ListToolkitsQuerySchema, {
        search: c.req.query('search'),
        connectedOnly: c.req.query('connectedOnly'),
        toolkits: c.req.query('toolkits'),
        limit: c.req.query('limit'),
        cursor: c.req.query('cursor'),
      })

      if (!queryResult.success)
        throw createBadRequestError('Invalid query parameters', 'INVALID_REQUEST', queryResult.issues)

      const result = await composioService.listToolkits(user.id, {
        search: queryResult.output.search || undefined,
        isConnected: queryResult.output.connectedOnly,
        toolkits: queryResult.output.toolkits,
        limit: queryResult.output.limit,
        cursor: queryResult.output.cursor || undefined,
      })

      return ok(c, result)
    })

    .post('/connections', connectLimiter, async (c) => {
      const user = c.get('user')!
      const body = await c.req.json().catch(() => null)
      const parsed = safeParse(InitiateConnectionBodySchema, body)

      if (!parsed.success)
        throw createBadRequestError('Invalid connection request', 'INVALID_REQUEST', parsed.issues)

      const result = await composioService.initiateConnection(
        user.id,
        parsed.output.toolkit,
        parsed.output.callbackUrl,
      )
      return created(c, result)
    })

    .delete('/connections/:connectedAccountId', connectLimiter, async (c) => {
      const user = c.get('user')!
      const connectedAccountId = c.req.param('connectedAccountId').trim()
      if (!connectedAccountId)
        throw createBadRequestError('Connected account id is required', 'INVALID_REQUEST')

      await composioService.disconnectAccount(user.id, connectedAccountId)
      return noContent(c)
    })

    .post('/tools/search', toolLimiter, async (c) => {
      const user = c.get('user')!
      const body = await c.req.json().catch(() => null)
      const parsed = safeParse(SearchToolsBodySchema, body)

      if (!parsed.success)
        throw createBadRequestError('Invalid tool search request', 'INVALID_REQUEST', parsed.issues)

      const result = await composioService.searchTools(user.id, parsed.output)
      return ok(c, result)
    })

    .post('/tools/execute', toolLimiter, async (c) => {
      const user = c.get('user')!
      const body = await c.req.json().catch(() => null)
      const parsed = safeParse(ExecuteToolBodySchema, body)

      if (!parsed.success)
        throw createBadRequestError('Invalid tool execute request', 'INVALID_REQUEST', parsed.issues)

      const result = await composioService.executeTool(user.id, parsed.output)
      return ok(c, result)
    })

    .get('/settings', async (c) => {
      const user = c.get('user')!
      return ok(c, await composioService.getSettings(user.id))
    })

    .put('/settings', async (c) => {
      const user = c.get('user')!
      const body = await c.req.json().catch(() => null)
      const parsed = safeParse(UpsertComposioSettingsBodySchema, body)

      if (!parsed.success)
        throw createBadRequestError('Invalid settings payload', 'INVALID_REQUEST', parsed.issues)

      const saved = await composioService.upsertSettings(user.id, parsed.output)
      return ok(c, saved)
    })
}
