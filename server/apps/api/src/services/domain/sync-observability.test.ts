import type { SyncMetrics } from '../../otel'
import type { HonoEnv } from '../../types/hono'

import { useLogger } from '@guiiai/logg'
import { createConflictError, createErrorHandler } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

import { recordSyncRequests, resolveSyncSurface, syncEndpoints, syncOutcomeOf } from './sync-observability'

function fakeMetrics() {
  return {
    requests: { add: vi.fn() },
    duration: { record: vi.fn() },
    feedLag: { record: vi.fn() },
    feedItems: { add: vi.fn() },
  } as unknown as SyncMetrics & { requests: { add: ReturnType<typeof vi.fn> }, duration: { record: ReturnType<typeof vi.fn> } }
}

const HEADER = 'x-airi-app-surface'

describe('sync observability', () => {
  it('takes only a known app surface, so a client cannot add a label value', () => {
    expect(resolveSyncSurface('desktop')).toBe('desktop')
    expect(resolveSyncSurface('mobile')).toBe('mobile')
    expect(resolveSyncSurface(undefined)).toBe('unknown')
    expect(resolveSyncSurface('user@example.com')).toBe('unknown')
  })

  it('reads a 409 as a conflict, another 4xx as a refusal, and a 5xx as a failure', () => {
    expect([200, 204, 409, 413, 401, 500, 503].map(syncOutcomeOf)).toEqual(['success', 'success', 'conflict', 'refused', 'refused', 'failed', 'failed'])
  })

  it('lists each sync route once', () => {
    const endpoints = syncEndpoints([{ path: 'character-cards', category: 'character-card' }])
    const keys = endpoints.map(endpoint => `${endpoint.method} ${endpoint.path}`)
    expect(new Set(keys).size).toBe(keys.length)
    expect(endpoints).toContainEqual({ method: 'GET', path: '/api/v1/sync/changes', kind: 'feed', direction: 'pull' })
    expect(endpoints).toContainEqual({ method: 'POST', path: '/api/v1/files/:id/download', kind: 'file', direction: 'pull' })
    expect(endpoints).toContainEqual({ method: 'PUT', path: '/api/v1/character-cards/:id', kind: 'character-card', direction: 'push' })
  })

  it('counts a request with its labels and the status of a thrown error, and no id of the user', async () => {
    const metrics = fakeMetrics()
    const app = new Hono<HonoEnv>()
    app.onError(createErrorHandler(useLogger('test')))
    for (const endpoint of syncEndpoints([{ path: 'character-cards', category: 'character-card' }]))
      app.on(endpoint.method, endpoint.path, recordSyncRequests(metrics, endpoint, HEADER))
    app.put('/api/v1/character-cards/:id', () => {
      throw createConflictError('changed on another device')
    })
    app.get('/api/v1/sync/changes', c => c.json({ cursor: 1 }))

    await app.request('/api/v1/sync/changes', { headers: { [HEADER]: 'web' } })
    await app.request('/api/v1/character-cards/card-a', { method: 'PUT' })

    expect(metrics.requests.add.mock.calls).toEqual([
      [1, { 'airi.sync.kind': 'feed', 'airi.sync.direction': 'pull', 'airi.app.surface': 'web', 'airi.sync.outcome': 'success' }],
      [1, { 'airi.sync.kind': 'character-card', 'airi.sync.direction': 'push', 'airi.app.surface': 'unknown', 'airi.sync.outcome': 'conflict', 'error.type': '409' }],
    ])
    expect(metrics.duration.record).toHaveBeenCalledTimes(2)
    // The labels name no route parameter, so a card id never reaches a series.
    expect(JSON.stringify(metrics.requests.add.mock.calls)).not.toContain('card-a')
  })
})
