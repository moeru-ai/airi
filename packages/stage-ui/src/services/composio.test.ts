import type { AppType } from '@proj-airi/api-server/app-type'

import { hc } from 'hono/client'
import { describe, expect, it, vi } from 'vitest'

import { createCloudComposioClient, normalizeToolkitSlug } from './composio'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('createCloudComposioClient', () => {
  it('normalizes toolkit slugs', () => {
    expect(normalizeToolkitSlug('  Gmail ')).toBe('gmail')
  })

  it('calls status, toolkits, connections, search, and execute routes via Hono RPC', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/api/v1/composio/status')
        return jsonResponse({ available: true })

      if (url.pathname === '/api/v1/composio/toolkits') {
        expect(url.searchParams.get('search')).toBe('gmail')
        expect(url.searchParams.get('connectedOnly')).toBe('true')
        expect(url.searchParams.get('toolkits')).toBe('gmail,notion')
        expect(url.searchParams.get('limit')).toBe('20')
        return jsonResponse({
          records: [{
            slug: 'gmail',
            name: 'Gmail',
            logo: null,
            isNoAuth: false,
            isConnected: true,
            connectedAccountId: 'ca_1',
            connectionStatus: 'ACTIVE',
          }],
          nextCursor: null,
          totalPages: 1,
        })
      }

      if (url.pathname === '/api/v1/composio/connections' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({
          toolkit: 'notion',
          callbackUrl: 'https://example.com/cb',
        })
        return jsonResponse({
          connectedAccountId: 'ca_new',
          redirectUrl: 'https://connect.example.com/auth',
          toolkit: 'notion',
        }, 201)
      }

      if (url.pathname === '/api/v1/composio/connections/ca_missing' && method === 'DELETE')
        return jsonResponse({ error: 'NOT_FOUND' }, 404)

      if (url.pathname === '/api/v1/composio/tools/search' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({
          query: 'read emails',
          toolkits: ['gmail'],
        })
        return jsonResponse({
          success: true,
          error: null,
          tools: [],
          toolkitStatuses: [],
          guidance: [],
        })
      }

      if (url.pathname === '/api/v1/composio/tools/execute' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({
          toolSlug: 'GMAIL_FETCH_EMAILS',
          arguments: { limit: 5 },
        })
        return jsonResponse({
          resultType: 'completed',
          data: { ok: true },
          error: null,
          logId: 'log_1',
        })
      }

      return jsonResponse({ message: 'unexpected route' }, 500)
    })

    const apiClient = hc<AppType>('https://api.example.com', { fetch: fetchMock })
    const composio = createCloudComposioClient(apiClient)

    expect(await composio.getStatus()).toEqual({ available: true })

    const listed = await composio.listToolkits({
      search: ' gmail ',
      connectedOnly: true,
      toolkits: ['Gmail', 'Notion'],
      limit: 20,
    })
    expect(listed.records[0]?.slug).toBe('gmail')

    const linked = await composio.initiateConnection('Notion', 'https://example.com/cb')
    expect(linked.connectedAccountId).toBe('ca_new')

    await expect(composio.disconnectAccount('ca_missing')).resolves.toBeUndefined()

    const searched = await composio.searchTools({ query: 'read emails', toolkits: ['Gmail'] })
    expect(searched.success).toBe(true)

    const executed = await composio.executeTool({ toolSlug: 'GMAIL_FETCH_EMAILS', arguments: { limit: 5 } })
    expect(executed.data).toEqual({ ok: true })
  })

  it('throws the server error message when a request fails', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({ message: 'Composio unavailable' }, 503))
    const apiClient = hc<AppType>('https://api.example.com', { fetch: fetchMock })
    const composio = createCloudComposioClient(apiClient)

    await expect(composio.listToolkits()).rejects.toThrow('Composio unavailable')
  })
})
