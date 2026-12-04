import type { BillingService } from '../../services/domain/billing/billing-service'
import type { FluxService } from '../../services/domain/flux'
import type { FluxTransactionService } from '../../services/domain/flux-transaction'
import type { HonoEnv } from '../../types/hono'

import { ApiError } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'

import { createFluxRoutes } from '.'

function createMockFluxService(): FluxService {
  return {
    getFlux: vi.fn(async (userId: string) => ({ userId, flux: 42, unsettledMicroFlux: 150_000, fallbackToFlux: false, capacitorPercent: 90, capacitorRechargesAt: null })),
    getCapacitorUsage: vi.fn(async () => ({
      startedAt: '2026-03-27T00:00:00.000Z',
      endsAt: '2026-03-28T00:00:00.000Z',
      records: [{ at: '2026-03-27T10:00:00.000Z', percent: 62 }],
    })),
    deleteAllForUser: vi.fn(async () => undefined),
  }
}

function createMockFluxTransactionService(): FluxTransactionService {
  return {
    getStats: vi.fn(async () => ({ capacity: 100 })),
    getHistory: vi.fn(async (_userId: string, limit: number, offset: number) => ({
      records: [{ id: 'tx-1', type: 'credit', amount: 5, description: 'Top up', metadata: { source: 'test' }, createdAt: new Date('2026-03-27T10:00:00.000Z') }],
      hasMore: limit === 100 && offset === 0,
    })),
    getUsageHistory: vi.fn(async () => ({
      records: [{ id: 'fee-1', sourceType: 'llm', sourceId: 'req-1', amountMicroFlux: 0, createdAt: new Date('2026-03-27T10:00:00Z') }],
      hasMore: true,
    })),
    getDailyUsage: vi.fn(async () => ({
      days: [{ date: '2026-03-27', microFlux: 1_550_000 }],
    })),
  }
}

function createMockBillingService(): Pick<BillingService, 'setFallbackToFlux'> {
  return { setFallbackToFlux: vi.fn(async () => undefined) }
}

function createTestApp(
  fluxService: FluxService,
  transactions: FluxTransactionService,
  authenticated = true,
  billing: Pick<BillingService, 'setFallbackToFlux'> = createMockBillingService(),
) {
  const app = new Hono<HonoEnv>()
  app.onError((error, c) => {
    if (error instanceof ApiError)
      return c.json({ error: error.errorCode, message: error.message, details: error.details }, error.statusCode)
    return c.json({ error: 'Internal Server Error', message: error.message }, 500)
  })
  app.use('*', async (c, next) => {
    c.set('user', authenticated ? { id: 'user-1', name: 'Test User', email: 'test@example.com', emailVerified: true, createdAt: new Date(), updatedAt: new Date() } : null)
    await next()
  })
  app.route('/api/v1/flux', createFluxRoutes(fluxService, transactions, billing))
  return app
}

describe('fluxRoutes', () => {
  it('preserves array metadata in history', async () => {
    const metadata = ['note']
    const transactions = createMockFluxTransactionService()
    vi.mocked(transactions.getHistory).mockResolvedValue({
      records: [{ id: 'tx-opaque', type: 'credit', amount: 5, description: 'Top up', metadata, createdAt: new Date('2026-03-27T10:00:00.000Z') }],
      hasMore: false,
    })
    const app = createTestApp(createMockFluxService(), transactions)
    const response = await app.request('/api/v1/flux/history')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ records: [{ metadata }] })
  })

  it('returns both buckets with the capacitor percent and the fallback choice', async () => {
    const flux = createMockFluxService()
    const app = createTestApp(flux, createMockFluxTransactionService())
    const response = await app.request('/api/v1/flux')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ userId: 'user-1', flux: 42, unsettledMicroFlux: 150_000, fallbackToFlux: false, capacitorPercent: 90, capacitorRechargesAt: null })
    expect(flux.getFlux).toHaveBeenCalledWith('user-1')
  })

  it('returns the capacitor usage of the authenticated wallet', async () => {
    const flux = createMockFluxService()
    const app = createTestApp(flux, createMockFluxTransactionService())
    const response = await app.request('/api/v1/flux/capacitor/usage')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      startedAt: '2026-03-27T00:00:00.000Z',
      endsAt: '2026-03-28T00:00:00.000Z',
      records: [{ at: '2026-03-27T10:00:00.000Z', percent: 62 }],
    })
    expect(flux.getCapacitorUsage).toHaveBeenCalledWith('user-1')
  })

  it('rejects an unauthenticated capacitor usage request', async () => {
    const flux = createMockFluxService()
    const app = createTestApp(flux, createMockFluxTransactionService(), false)
    const response = await app.request('/api/v1/flux/capacitor/usage')
    expect(response.status).toBe(401)
    expect(flux.getCapacitorUsage).not.toHaveBeenCalled()
  })

  it('clamps integer history pagination', async () => {
    const transactions = createMockFluxTransactionService()
    const app = createTestApp(createMockFluxService(), transactions)
    const response = await app.request('/api/v1/flux/history?limit=999&offset=-12')
    expect(response.status).toBe(200)
    expect(transactions.getHistory).toHaveBeenCalledWith('user-1', 100, 0)
    expect(await response.json()).toEqual({
      records: [{ id: 'tx-1', type: 'credit', amount: 5, description: 'Top up', metadata: { source: 'test' }, createdAt: '2026-03-27T10:00:00.000Z' }],
      hasMore: true,
    })
  })

  it('keeps the deployed paginated fee listing available', async () => {
    const transactions = createMockFluxTransactionService()
    const app = createTestApp(createMockFluxService(), transactions)
    const response = await app.request('/api/v1/flux/usage?limit=20&offset=5')
    expect(response.status).toBe(200)
    expect(transactions.getUsageHistory).toHaveBeenCalledWith('user-1', 20, 5)
    expect(await response.json()).toEqual({
      records: [{ id: 'fee-1', sourceType: 'llm', sourceId: 'req-1', amountMicroFlux: 0, createdAt: '2026-03-27T10:00:00.000Z' }],
      hasMore: true,
    })
  })

  it('returns the daily usage of the authenticated wallet in the requested time zone', async () => {
    const transactions = createMockFluxTransactionService()
    const app = createTestApp(createMockFluxService(), transactions)
    const response = await app.request('/api/v1/flux/usage/daily?timeZone=Asia/Shanghai')
    expect(response.status).toBe(200)
    expect(transactions.getDailyUsage).toHaveBeenCalledWith('user-1', 'Asia/Shanghai')
    expect(await response.json()).toEqual({
      days: [{ date: '2026-03-27', microFlux: 1_550_000 }],
    })
  })

  it.each([
    ['a missing name', ''],
    ['an empty name', '?timeZone='],
  ])('rejects %s as the time zone', async (_label, query) => {
    const transactions = createMockFluxTransactionService()
    const app = createTestApp(createMockFluxService(), transactions)
    const response = await app.request(`/api/v1/flux/usage/daily${query}`)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'INVALID_TIME_ZONE' })
    expect(transactions.getDailyUsage).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated fee history requests before reading the database', async () => {
    const transactions = createMockFluxTransactionService()
    const app = createTestApp(createMockFluxService(), transactions, false)
    const response = await app.request('/api/v1/flux/usage')
    expect(response.status).toBe(401)
    expect(transactions.getUsageHistory).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated daily usage requests before reading the database', async () => {
    const transactions = createMockFluxTransactionService()
    const app = createTestApp(createMockFluxService(), transactions, false)
    const response = await app.request('/api/v1/flux/usage/daily?timeZone=UTC')
    expect(response.status).toBe(401)
    expect(transactions.getDailyUsage).not.toHaveBeenCalled()
  })

  it('saves the fallback choice for the authenticated wallet', async () => {
    const billing = createMockBillingService()
    const app = createTestApp(createMockFluxService(), createMockFluxTransactionService(), true, billing)
    const response = await app.request('/api/v1/flux/fallback', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fallbackToFlux: true }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ fallbackToFlux: true })
    expect(billing.setFallbackToFlux).toHaveBeenCalledWith('user-1', true)
  })

  it('rejects an invalid fallback body', async () => {
    const billing = createMockBillingService()
    const app = createTestApp(createMockFluxService(), createMockFluxTransactionService(), true, billing)
    const response = await app.request('/api/v1/flux/fallback', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fallbackToFlux: 'yes' }),
    })
    expect(response.status).toBe(400)
    expect(billing.setFallbackToFlux).not.toHaveBeenCalled()
  })
})
