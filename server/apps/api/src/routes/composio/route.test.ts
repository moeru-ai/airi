import type { Database } from '../../libs/db'
import type { ComposioClientAdapter } from '../../services/adapters/composio'
import type { HonoEnv } from '../../types/hono'

import { Buffer } from 'node:buffer'

import { ApiError } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createComposioRoutes } from '.'
import { mockDB } from '../../libs/mock-db'
import { createComposioService } from '../../services/domain/composio'
import { createEnvelopeCrypto } from '../../utils/envelope-crypto'

import * as schema from '../../schemas'

function createTestApp(adapter: ComposioClientAdapter, db: Database) {
  const service = createComposioService(
    db,
    createEnvelopeCrypto({ masterKey: Buffer.alloc(32, 9) }),
    adapter,
  )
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
  let db: Database
  let testUser: { id: string }

  beforeAll(async () => {
    db = await mockDB(schema)
    const [user] = await db.insert(schema.user).values({
      id: 'user-composio-1',
      name: 'Test User',
      email: 'composio@example.com',
    }).returning()
    testUser = user
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects unauthenticated requests with 401', async () => {
    const { app } = createTestApp(createMockAdapter(true), db)
    const res = await app.request('/status')
    expect(res.status).toBe(401)
  })

  it('reports unavailable and returns 503 COMPOSIO_DISABLED when server key is missing', async () => {
    const { app } = createTestApp(createMockAdapter(false), db)

    const statusRes = await app.fetch(new Request('http://localhost/status'), { user: testUser } as never)
    expect(statusRes.status).toBe(200)
    expect(await statusRes.json()).toEqual({ available: false })

    const toolkitsRes = await app.fetch(new Request('http://localhost/toolkits'), { user: testUser } as never)
    expect(toolkitsRes.status).toBe(503)
    expect(await toolkitsRes.json()).toMatchObject({ error: 'COMPOSIO_DISABLED' })
  })

  it('lists toolkits, initiates OAuth links, and enforces disconnect ownership', async () => {
    const adapter = createMockAdapter(true)
    const { app } = createTestApp(adapter, db)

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
    const { app } = createTestApp(adapter, db)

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

  it('persists envelope-encrypted user settings and soft-deletes them on account deletion', async () => {
    const adapter = createMockAdapter(false)
    const { app, service } = createTestApp(adapter, db)

    const initial = await app.fetch(new Request('http://localhost/settings'), { user: testUser } as never)
    expect(initial.status).toBe(200)
    expect(await initial.json()).toEqual({ settings: null, updatedAt: null })

    const payload = {
      enabled: true,
      preferredSource: 'cloud',
      toolkitSourceOverrides: { gmail: 'local' },
      disabledToolkits: ['slack'],
      localApiKey: 'ak_local_secret',
      localBaseUrl: 'https://backend.composio.dev',
      localUserId: 'airi-local-1',
    }
    const saved = await app.fetch(new Request('http://localhost/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }), { user: testUser } as never)
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ settings: payload })

    const loaded = await app.fetch(new Request('http://localhost/settings'), { user: testUser } as never)
    expect(loaded.status).toBe(200)
    expect(await loaded.json()).toMatchObject({ settings: payload })

    await service.deleteAllForUser(testUser.id)
    expect(adapter.deleteAllForUser).toHaveBeenCalledWith(testUser.id)

    const afterDelete = await app.fetch(new Request('http://localhost/settings'), { user: testUser } as never)
    expect(afterDelete.status).toBe(200)
    expect(await afterDelete.json()).toEqual({ settings: null, updatedAt: null })
  })
})
