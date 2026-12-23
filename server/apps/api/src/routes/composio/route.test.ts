import type { ComposioClientAdapter } from '../../services/adapters/composio'
import type { HonoEnv } from '../../types/hono'

import { ApiError } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createComposioRoutes } from '.'
import { createComposioService } from '../../services/domain/composio'

function createTestApp(adapter: ComposioClientAdapter) {
  const service = createComposioService(adapter)
  const app = new Hono<HonoEnv>()

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({
        error: err.errorCode,
        message: err.message,
        details: err.details,
      }, err.statusCode)
    }
    return c.json({ error: 'INTERNAL_SERVER_ERROR', message: err.message }, 500)
  })

  app.use('*', async (c, next) => {
    const user = (c.env as { user?: { id: string } })?.user
    if (user)
      c.set('user', user as never)
    await next()
  })

  app.route('/', createComposioRoutes(service))
  return { app, service }
}

function createMockAdapter(available = true): ComposioClientAdapter {
  return {
    isAvailable: vi.fn(() => available),
    listToolkits: vi.fn(async () => ({
      records: [{
        slug: 'gmail',
        name: 'Gmail',
        logo: 'https://example.com/gmail.png',
        isNoAuth: false,
        isConnected: true,
        connectedAccountId: 'ca_gmail',
        connectionStatus: 'ACTIVE',
      }],
      nextCursor: null,
      totalPages: 1,
    })),
    initiateConnection: vi.fn(async (_userId, toolkit) => ({
      connectedAccountId: 'ca_new',
      redirectUrl: `https://connect.example.com/oauth/${toolkit}`,
      toolkit,
    })),
    disconnectAccount: vi.fn(async (_userId, id) => id === 'ca_gmail'),
    searchTools: vi.fn(async () => ({
      success: true,
      error: null,
      tools: [{
        toolSlug: 'GMAIL_FETCH_EMAILS',
        toolkit: 'gmail',
        description: 'Fetch emails',
        inputSchema: { type: 'object', properties: {} },
      }],
      toolkitStatuses: [{
        toolkit: 'gmail',
        hasActiveConnection: true,
        statusMessage: 'Connected',
      }],
      guidance: ['Use GMAIL_FETCH_EMAILS to read recent messages.'],
    })),
    executeTool: vi.fn(async () => ({
      resultType: 'completed' as const,
      data: { count: 2 },
      error: null,
      logId: 'log_1',
    })),
    deleteAllForUser: vi.fn(async () => {}),
  }
}

describe('composioRoutes', () => {
  const testUser = { id: 'user-composio-1' }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects unauthenticated requests with 401', async () => {
    const { app } = createTestApp(createMockAdapter(true))
    const res = await app.request('/status')
    expect(res.status).toBe(401)
  })

  it('reports unavailable and returns 503 COMPOSIO_DISABLED when server key is missing', async () => {
    const { app } = createTestApp(createMockAdapter(false))

    const statusRes = await app.fetch(new Request('http://localhost/status'), { user: testUser } as never)
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({ available: false })

    const toolkitsRes = await app.fetch(new Request('http://localhost/toolkits'), { user: testUser } as never)
    expect(toolkitsRes.status).toBe(503)
    expect(await toolkitsRes.json()).toMatchObject({ error: 'COMPOSIO_DISABLED' })
  })

  it('lists toolkits, initiates OAuth links, and enforces disconnect ownership', async () => {
    const adapter = createMockAdapter(true)
    const { app } = createTestApp(adapter)

    const listRes = await app.fetch(new Request('http://localhost/toolkits?search=gmail&connectedOnly=true&limit=20'), { user: testUser } as never)
    expect(listRes.status).toBe(200)
    expect(adapter.listToolkits).toHaveBeenCalledWith(testUser.id, {
      search: 'gmail',
      isConnected: true,
      toolkits: undefined,
      limit: 20,
      cursor: undefined,
    })

    const badCallback = await app.fetch(new Request('http://localhost/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolkit: 'notion', callbackUrl: 'javascript:alert(1)' }),
    }), { user: testUser } as never)
    expect(badCallback.status).toBe(400)

    const linkRes = await app.fetch(new Request('http://localhost/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolkit: 'Notion', callbackUrl: 'https://example.com/callback' }),
    }), { user: testUser } as never)
    expect(linkRes.status).toBe(201)
    expect(await linkRes.json()).toEqual({
      connectedAccountId: 'ca_new',
      redirectUrl: 'https://connect.example.com/oauth/notion',
      toolkit: 'notion',
    })

    const missingDisconnect = await app.fetch(new Request('http://localhost/connections/ca_foreign', {
      method: 'DELETE',
    }), { user: testUser } as never)
    expect(missingDisconnect.status).toBe(404)

    const ownedDisconnect = await app.fetch(new Request('http://localhost/connections/ca_gmail', {
      method: 'DELETE',
    }), { user: testUser } as never)
    expect(ownedDisconnect.status).toBe(204)
  })

  it('proxies tool search and execution with Valibot validation', async () => {
    const adapter = createMockAdapter(true)
    const { app } = createTestApp(adapter)

    const searchRes = await app.fetch(new Request('http://localhost/tools/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'read unread emails', toolkits: ['Gmail'] }),
    }), { user: testUser } as never)
    expect(searchRes.status).toBe(200)
    expect(adapter.searchTools).toHaveBeenCalledWith(testUser.id, {
      query: 'read unread emails',
      toolkits: ['gmail'],
    })

    const execRes = await app.fetch(new Request('http://localhost/tools/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolSlug: 'GMAIL_FETCH_EMAILS', arguments: { limit: 5 } }),
    }), { user: testUser } as never)
    expect(execRes.status).toBe(200)
    expect(await execRes.json()).toEqual({
      resultType: 'completed',
      data: { count: 2 },
      error: null,
      logId: 'log_1',
    })

    const invalidExec = await app.fetch(new Request('http://localhost/tools/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolSlug: 'bad slug with spaces!' }),
    }), { user: testUser } as never)
    expect(invalidExec.status).toBe(400)
  })

  it('cleans up Composio connections on account deletion', async () => {
    const adapter = createMockAdapter(true)
    const { service } = createTestApp(adapter)

    await service.deleteAllForUser(testUser.id)
    expect(adapter.deleteAllForUser).toHaveBeenCalledWith(testUser.id)
  })
})
