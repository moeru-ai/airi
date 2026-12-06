import { describe, expect, it, vi } from 'vitest'

import { createLocalComposioAdapter } from './composio'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('createLocalComposioAdapter', () => {
  it('creates and caches a session, and recreates it on 404 stale session errors', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ session_id: 'sess_1' }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Session expired' }, 404))
      .mockResolvedValueOnce(jsonResponse({ session_id: 'sess_2' }))
      .mockResolvedValueOnce(jsonResponse({
        items: [{
          slug: 'GMAIL',
          name: 'Gmail',
          is_no_auth: false,
          meta: { logo: 'https://example.com/gmail.png' },
          connected_account: { id: 'ca_1', status: 'ACTIVE' },
        }],
        next_cursor: null,
        total_pages: 1,
      }))

    const adapter = createLocalComposioAdapter({
      apiKey: 'ak_local_test',
      userId: 'airi-local-1',
      baseUrl: 'https://example.com',
      fetchImpl: fetchMock,
    })

    const result = await adapter.listToolkits({ search: 'gmail' })

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(result.records).toEqual([{
      slug: 'gmail',
      name: 'Gmail',
      logo: 'https://example.com/gmail.png',
      isNoAuth: false,
      isConnected: true,
      connectedAccountId: 'ca_1',
      connectionStatus: 'ACTIVE',
    }])
  })

  it('initiates connections, searches tools, executes tools, and disconnects accounts', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ session_id: 'sess_ok' }))
      .mockResolvedValueOnce(jsonResponse({
        connected_account_id: 'ca_new',
        redirect_url: 'https://connect.example.com/auth',
      }))
      .mockResolvedValueOnce(jsonResponse({
        success: true,
        error: null,
        results: [{
          primary_tool_slugs: ['NOTION_SEARCH'],
          related_tool_slugs: [],
          execution_guidance: 'Use NOTION_SEARCH with a query.',
        }],
        tool_schemas: {
          NOTION_SEARCH: {
            tool_slug: 'NOTION_SEARCH',
            toolkit: 'NOTION',
            description: 'Search pages',
            input_schema: { type: 'object', properties: { query: { type: 'string' } } },
          },
        },
        toolkit_connection_statuses: [{
          toolkit: 'NOTION',
          has_active_connection: true,
          status_message: 'Connected',
        }],
        next_steps_guidance: [],
      }))
      .mockResolvedValueOnce(jsonResponse({
        result_type: 'completed',
        data: { pages: ['Roadmap'] },
        error: null,
        log_id: 'log_abc',
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))

    const adapter = createLocalComposioAdapter({
      apiKey: 'ak_local_test',
      userId: 'airi-local-2',
      baseUrl: 'https://example.com',
      fetchImpl: fetchMock,
    })

    const link = await adapter.initiateConnection('Notion')
    expect(link).toEqual({
      connectedAccountId: 'ca_new',
      redirectUrl: 'https://connect.example.com/auth',
      toolkit: 'notion',
    })

    const search = await adapter.searchTools({ query: 'find roadmap', toolkits: ['notion'] })
    expect(search.tools[0]?.toolSlug).toBe('NOTION_SEARCH')
    expect(search.tools[0]?.toolkit).toBe('notion')

    const exec = await adapter.executeTool({ toolSlug: 'NOTION_SEARCH', arguments: { query: 'roadmap' } })
    expect(exec).toEqual({
      resultType: 'completed',
      data: { pages: ['Roadmap'] },
      error: null,
      logId: 'log_abc',
    })

    await expect(adapter.disconnectAccount('ca_new')).resolves.toBeUndefined()
  })
})
