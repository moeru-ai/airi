import type { Context, MiddlewareHandler } from 'hono'

import type { SyncMetrics } from '../../otel'
import type { HonoEnv } from '../../types/hono'

import { performance } from 'node:perf_hooks'

import { picklist, safeParse } from 'valibot'

/** The kinds of data that the sync routes carry. `feed` is the change feed, which reads every kind. */
export type SyncMetricKind = 'feed' | 'chat' | 'character-card' | 'character-memory' | 'setting' | 'recipe' | 'tool-card' | 'file' | 'display-model'
export type SyncDirection = 'pull' | 'push'
export type SyncOutcome = 'success' | 'conflict' | 'refused' | 'failed'

/**
 * The app surface that sent a sync request, from the `x-airi-app-surface` header. A missing or unknown value is
 * `unknown`, so a client can never add a label value.
 */
const SyncSurfaceSchema = picklist(['web', 'desktop', 'mobile'])
export type SyncSurface = 'web' | 'desktop' | 'mobile' | 'unknown'

export function resolveSyncSurface(header: string | undefined): SyncSurface {
  const result = safeParse(SyncSurfaceSchema, header)
  return result.success ? result.output : 'unknown'
}

/** One route of the account sync, as the metrics count it. */
export interface SyncEndpoint {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  kind: SyncMetricKind
  direction: SyncDirection
}

/** The routes of a kind with directly uploaded files: display models and account files share this shape. */
function uploadEndpoints(base: string, kind: SyncMetricKind): SyncEndpoint[] {
  return [
    { method: 'POST', path: `${base}/uploads`, kind, direction: 'push' },
    { method: 'POST', path: `${base}/uploads/:uploadId/complete`, kind, direction: 'push' },
    { method: 'POST', path: `${base}/:id/download`, kind, direction: 'pull' },
    { method: 'PATCH', path: `${base}/:id`, kind, direction: 'push' },
    { method: 'DELETE', path: `${base}/:id`, kind, direction: 'push' },
  ]
}

/**
 * Every route that moves account data between a device and the account. Each route is listed once, so one request
 * is counted once. History reads of a document are not sync traffic and stay out.
 */
export function syncEndpoints(documents: readonly { path: string, category: Extract<SyncMetricKind, 'character-card' | 'character-memory' | 'setting' | 'recipe' | 'tool-card'> }[]): SyncEndpoint[] {
  return [
    { method: 'GET', path: '/api/v1/sync/changes', kind: 'feed', direction: 'pull' },
    { method: 'POST', path: '/api/v1/chats/batch', kind: 'chat', direction: 'push' },
    ...documents.flatMap(({ path, category }): SyncEndpoint[] => [
      { method: 'GET', path: `/api/v1/${path}`, kind: category, direction: 'pull' },
      { method: 'PUT', path: `/api/v1/${path}/:id`, kind: category, direction: 'push' },
      { method: 'DELETE', path: `/api/v1/${path}/:id`, kind: category, direction: 'push' },
    ]),
    { method: 'GET', path: '/api/v1/display-models', kind: 'display-model', direction: 'pull' },
    ...uploadEndpoints('/api/v1/display-models', 'display-model'),
    ...uploadEndpoints('/api/v1/files', 'file'),
  ]
}

/**
 * A 409 is a conflict, another 4xx is a refusal, a 5xx is a failure of the server. A conflict is not a success:
 * whether the device recovers depends on the route. See section 9 of `2026-12-06-account-change-feed.md`.
 */
export function syncOutcomeOf(status: number): SyncOutcome {
  if (status < 400)
    return 'success'
  if (status === 409)
    return 'conflict'
  return status < 500 ? 'refused' : 'failed'
}

/**
 * Counts each request of one sync route with its outcome and server time.
 *
 * Use when:
 * - `app.ts` mounts it on each route of {@link syncEndpoints}.
 *
 * Expects:
 * - The error handler of the app has turned a thrown error into the response before this reads the status.
 */
export function recordSyncRequests(metrics: SyncMetrics, endpoint: Pick<SyncEndpoint, 'kind' | 'direction'>, surfaceHeader: string): MiddlewareHandler<HonoEnv> {
  return async (c: Context<HonoEnv>, next) => {
    const startedAt = performance.now()
    await next()
    const outcome = syncOutcomeOf(c.res.status)
    const labels = {
      'airi.sync.kind': endpoint.kind,
      'airi.sync.direction': endpoint.direction,
      'airi.app.surface': resolveSyncSurface(c.req.header(surfaceHeader)),
      'airi.sync.outcome': outcome,
    }
    metrics.requests.add(1, outcome === 'success' ? labels : { ...labels, 'error.type': String(c.res.status) })
    metrics.duration.record((performance.now() - startedAt) / 1000, labels)
  }
}
