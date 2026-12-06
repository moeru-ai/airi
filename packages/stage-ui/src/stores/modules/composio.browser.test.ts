import type { CloudComposioClient } from '../../services/composio'

import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

import { COMPOSIO_TOOLSET_PROMPT } from '../../tools/composio'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'
import { useAuthStore } from '../auth'
import { useComposioStore } from './composio'

function createMockCloudClient(overrides: Partial<CloudComposioClient> = {}): CloudComposioClient {
  return {
    getStatus: vi.fn(async () => ({ available: true })),
    listToolkits: vi.fn(async () => ({
      records: [{
        slug: 'gmail',
        name: 'Gmail',
        logo: 'https://example.com/gmail.png',
        isNoAuth: false,
        isConnected: true,
        connectedAccountId: 'ca_cloud_gmail',
        connectionStatus: 'ACTIVE',
      }],
      nextCursor: null,
      totalPages: 1,
    })),
    initiateConnection: vi.fn(async toolkit => ({
      connectedAccountId: `ca_cloud_${toolkit}`,
      redirectUrl: `https://connect.example.com/${toolkit}`,
      toolkit,
    })),
    disconnectAccount: vi.fn(async () => {}),
    searchTools: vi.fn(async () => ({
      success: true,
      error: null,
      tools: [{
        toolSlug: 'GMAIL_FETCH_EMAILS',
        toolkit: 'gmail',
        description: 'Fetch emails from Gmail',
        inputSchema: { type: 'object', properties: {} },
      }],
      toolkitStatuses: [{ toolkit: 'gmail', hasActiveConnection: true, statusMessage: 'Connected' }],
      guidance: [],
    })),
    executeTool: vi.fn(async () => ({
      resultType: 'completed' as const,
      data: { source: 'cloud' },
      error: null,
      logId: 'log_cloud',
    })),
    getSettings: vi.fn(async () => ({ settings: null, updatedAt: null })),
    upsertSettings: vi.fn(async settings => ({ settings, updatedAt: '2026-12-06T09:00:00.000Z' })),
    ...overrides,
  }
}

describe('useComposioStore', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('works signed-out with a local BYOK key and mounts the toolset prompt only when configured', async () => {
    const store = useComposioStore()
    const promptsStore = useLlmToolsetPromptsStore()

    expect(store.configured).toBe(false)
    expect(promptsStore.activeToolsetPrompt).not.toContain(COMPOSIO_TOOLSET_PROMPT)

    store.enabled = true
    store.localApiKey = 'ak_local_only'
    await nextTick()

    expect(store.configured).toBe(true)
    expect(promptsStore.activeToolsetPrompt).toContain(COMPOSIO_TOOLSET_PROMPT)

    store.resetState()
    await nextTick()
    expect(store.configured).toBe(false)
    expect(promptsStore.activeToolsetPrompt).not.toContain(COMPOSIO_TOOLSET_PROMPT)
  })

  it('merges cloud and local toolkits, routes executeTool to one source, and detects migration candidates', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/v3.1/tool_router/session')) {
        return new Response(JSON.stringify({ session_id: 'local_sess_1' }), { status: 200 })
      }
      if (url.includes('/toolkits')) {
        return new Response(JSON.stringify({
          items: [
            {
              slug: 'gmail',
              name: 'Gmail',
              is_no_auth: false,
              meta: { logo: null },
              connected_account: { id: 'ca_local_gmail', status: 'ACTIVE' },
            },
            {
              slug: 'notion',
              name: 'Notion',
              is_no_auth: false,
              meta: { logo: 'https://example.com/notion.png' },
              connected_account: { id: 'ca_local_notion', status: 'ACTIVE' },
            },
          ],
          next_cursor: null,
          total_pages: 1,
        }), { status: 200 })
      }
      if (url.includes('/execute')) {
        return new Response(JSON.stringify({
          result_type: 'completed',
          data: { source: 'local' },
          error: null,
          log_id: 'log_local',
        }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const authStore = useAuthStore()
    const cloudClient = createMockCloudClient()
    const store = useComposioStore()
    store.setCloudClientForTesting(cloudClient)
    store.enabled = true
    store.preferredSource = 'cloud'
    store.localApiKey = 'ak_local_test'
    store.localBaseUrl = 'https://example.com'

    authStore.user = { id: 'user-1', name: 'Test', email: 'test@example.com' } as never
    authStore.session = { id: 'session-1', userId: 'user-1' } as never

    await store.checkCloudAvailability()
    await store.refreshToolkits()

    expect(store.cloudError).toBeNull()
    expect(store.localError).toBeNull()
    expect(store.hasCloudConfig).toBe(true)
    expect(store.hasLocalConfig).toBe(true)

    // Gmail is connected on both cloud and local -> preferredSource ('cloud') wins.
    const gmail = store.toolkits.find(item => item.slug === 'gmail')
    expect(gmail?.hasBothConnections).toBe(true)
    expect(gmail?.activeSource).toBe('cloud')

    // Notion is connected on local only -> appears as a migration candidate.
    expect(store.migrationCandidates).toEqual([{
      slug: 'notion',
      name: 'Notion',
      logo: 'https://example.com/notion.png',
      localConnectedAccountId: 'ca_local_notion',
    }])

    // Executing a Gmail tool calls cloud ONLY (never double-executes on local).
    const gmailResult = await store.executeTool({ toolSlug: 'GMAIL_FETCH_EMAILS', arguments: {} })
    expect(gmailResult.data).toEqual({ source: 'cloud' })
    expect(cloudClient.executeTool).toHaveBeenCalledTimes(1)

    // Executing a Notion tool routes to local ONLY.
    const notionResult = await store.executeTool({ toolSlug: 'NOTION_SEARCH', arguments: {} })
    expect(notionResult.data).toEqual({ source: 'local' })
    expect(cloudClient.executeTool).toHaveBeenCalledTimes(1)
    expect(fetchSpy).toHaveBeenCalled()
  })
})
