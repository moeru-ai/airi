import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

import { COMPOSIO_FLAG } from '../../libs/feature-flags'
import { COMPOSIO_CONNECT_GUIDANCE_PROMPT, COMPOSIO_TOOLSET_PROMPT } from '../../tools/composio'
import { useLlmToolsetPromptsStore } from '../ai/chat-llm/toolset-prompts'
import { useAuthStore } from '../auth'
import { useFeatureFlagsStore } from '../feature-flags'
import { useComposioStore } from './composio'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('useComposioStore', () => {
  let pinia: ReturnType<typeof createPinia>

  beforeEach(() => {
    localStorage.clear()
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    disposePinia(pinia)
    setActivePinia(undefined)
    localStorage.clear()
  })

  it('makes no Composio requests when the rollout flag is disabled or signed out', async () => {
    const composioRequests: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const { pathname } = new URL(url, window.location.origin)
      if (pathname.includes('/api/v1/composio'))
        composioRequests.push(pathname)
      if (pathname.endsWith('/v1/feature-flags'))
        return jsonResponse({ flags: [] })
      return jsonResponse({}, 404)
    })

    const authStore = useAuthStore()
    const store = useComposioStore()
    const promptsStore = useLlmToolsetPromptsStore()

    await store.ensureLoaded()
    expect(store.configured).toBe(false)
    expect(composioRequests).toEqual([])
    expect(promptsStore.activeToolsetPrompt).not.toContain(COMPOSIO_TOOLSET_PROMPT)

    // Even after sign-in, a missing cloud rollout grant keeps Composio silent.
    authStore.user = { id: 'user-1', name: 'Test', email: 'test@example.com' } as never
    authStore.session = { id: 'session-1', userId: 'user-1' } as never
    await nextTick()
    await store.ensureLoaded()

    expect(store.configured).toBe(false)
    expect(composioRequests).toEqual([])
  })

  it('activates automatically once signed in with at least one connected app, and deactivates when disconnected', async () => {
    let connected = false
    let executeCalls = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const { pathname } = new URL(url, window.location.origin)
      const method = (init?.method ?? 'GET').toUpperCase()

      if (pathname.endsWith('/v1/feature-flags')) {
        return jsonResponse({
          flags: [{ key: COMPOSIO_FLAG.key, mode: 'cloud-controlled', source: 'account' }],
        })
      }
      if (pathname.endsWith('/api/v1/composio/status')) {
        return jsonResponse({ available: true })
      }
      if (pathname.endsWith('/api/v1/composio/toolkits')) {
        return jsonResponse({
          records: [{
            slug: 'gmail',
            name: 'Gmail',
            logo: 'https://example.com/gmail.png',
            isNoAuth: false,
            isConnected: connected,
            connectedAccountId: connected ? 'ca_cloud_gmail' : null,
            connectionStatus: connected ? 'ACTIVE' : null,
          }],
          nextCursor: null,
          totalPages: 1,
        })
      }
      if (pathname.endsWith('/api/v1/composio/connections/ca_cloud_gmail') && method === 'DELETE') {
        connected = false
        return new Response(null, { status: 204 })
      }
      if (pathname.endsWith('/api/v1/composio/tools/execute') && method === 'POST') {
        executeCalls += 1
        return jsonResponse({
          resultType: 'completed',
          data: { ok: true },
          error: null,
          logId: 'log_cloud',
        })
      }

      return jsonResponse({}, 404)
    })

    const authStore = useAuthStore()
    const featureFlagsStore = useFeatureFlagsStore()
    const promptsStore = useLlmToolsetPromptsStore()
    const store = useComposioStore()

    authStore.user = { id: 'user-1', name: 'Test', email: 'test@example.com' } as never
    authStore.session = { id: 'session-1', userId: 'user-1' } as never
    await nextTick()
    await featureFlagsStore.refresh()
    await store.refreshToolkits()
    await nextTick()

    // Signed in with 0 connected apps -> service is ready for connection guidance, not yet configured for execution.
    expect(store.available).toBe(true)
    expect(store.serviceReady).toBe(true)
    expect(store.connectedToolkits).toHaveLength(0)
    expect(store.configured).toBe(false)
    expect(promptsStore.activeToolsetPrompt).toContain(COMPOSIO_CONNECT_GUIDANCE_PROMPT)
    expect(promptsStore.activeToolsetPrompt).not.toContain(COMPOSIO_TOOLSET_PROMPT)

    // Once at least one app is connected -> active automatically with full toolset prompt.
    connected = true
    await store.refreshToolkits()
    await nextTick()

    expect(store.connectedToolkits).toHaveLength(1)
    expect(store.configured).toBe(true)
    expect(promptsStore.activeToolsetPrompt).toContain(COMPOSIO_TOOLSET_PROMPT)

    const result = await store.executeTool({ toolSlug: 'GMAIL_FETCH_EMAILS', arguments: {} })
    expect(result.data).toEqual({ ok: true })
    expect(executeCalls).toBe(1)

    // Disconnecting the last app returns to lightweight connection guidance while still signed in.
    await store.disconnectToolkit('gmail')
    await nextTick()

    expect(store.connectedToolkits).toHaveLength(0)
    expect(store.configured).toBe(false)
    expect(promptsStore.activeToolsetPrompt).toContain(COMPOSIO_CONNECT_GUIDANCE_PROMPT)
    expect(promptsStore.activeToolsetPrompt).not.toContain(COMPOSIO_TOOLSET_PROMPT)
  })
})
