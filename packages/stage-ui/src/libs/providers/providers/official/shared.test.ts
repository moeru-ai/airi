import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '../../../../stores/auth'
import { AIRI_CHAT_SESSION_ID_HEADER } from '../../../product-signals/headers'
import { withCredentials } from './shared'

vi.mock('../../../../stores/chat/session-store', () => ({
  useChatSessionStore: () => ({ activeSessionId: 'open-session' }),
}))

describe('official provider withCredentials', () => {
  let pinia: ReturnType<typeof createPinia>
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    useAuthStore().token = 'token'
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    disposePinia(pinia)
    vi.unstubAllGlobals()
  })

  function sentHeaders(callIndex = 0) {
    return new Headers(fetchMock.mock.calls[callIndex]![1]!.headers)
  }

  it('keeps the session ID that a background turn sends', async () => {
    await withCredentials()('https://api.example/chat', { headers: { [AIRI_CHAT_SESSION_ID_HEADER]: 'background-session' } })
    expect(sentHeaders().get(AIRI_CHAT_SESSION_ID_HEADER)).toBe('background-session')
    expect(sentHeaders().get('Authorization')).toBe('Bearer token')
  })

  it('uses the open session for a request that names none', async () => {
    await withCredentials()('https://api.example/audio/speech', {})
    expect(sentHeaders().get(AIRI_CHAT_SESSION_ID_HEADER)).toBe('open-session')
  })

  it('refreshes the access token on 401 and retries with the new Bearer token', async () => {
    const authStore = useAuthStore()
    const refresh = vi.spyOn(authStore, 'refreshTokenNow').mockResolvedValue('renewed-token')
    fetchMock
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))

    const response = await withCredentials()('https://api.example/chat', {
      method: 'POST',
      headers: { [AIRI_CHAT_SESSION_ID_HEADER]: 'chat-1' },
      body: JSON.stringify({ model: 'test' }),
    })

    expect(response.status).toBe(200)
    expect(refresh).toHaveBeenCalledExactlyOnceWith(authStore.sessionVersion)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentHeaders(0).get('Authorization')).toBe('Bearer token')
    expect(sentHeaders(1).get('Authorization')).toBe('Bearer renewed-token')
    expect(sentHeaders(1).get(AIRI_CHAT_SESSION_ID_HEADER)).toBe('chat-1')
  })

  it('aborts a streaming upload when session ownership changes during pre-refresh', async () => {
    const authStore = useAuthStore()
    authStore.refreshToken = 'old-refresh'
    authStore.tokenExpiry = Date.now() - 1000
    const initialVersion = authStore.sessionVersion
    const refresh = vi.spyOn(authStore, 'refreshTokenNow').mockImplementation(async () => {
      authStore.sessionVersion += 1
      authStore.token = 'other-account-token'
      return null
    })

    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
        controller.close()
      },
    })

    const response = await withCredentials()('https://api.example/audio/transcriptions/stream', {
      method: 'POST',
      headers: { [AIRI_CHAT_SESSION_ID_HEADER]: 'account-a-chat' },
      body,
    })

    expect(refresh).toHaveBeenCalledExactlyOnceWith(initialVersion)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(response.status).toBe(401)
  })

  // Chromium answers a half-duplex upload only after the body ends, so a live microphone
  // upload longer than the response limit must not be aborted.
  it('starts the response deadline of a streaming upload when the upload ends', async () => {
    vi.useFakeTimers()
    try {
      let sendChunk: (chunk: Uint8Array) => void = () => {}
      let endUpload: () => void = () => {}
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          sendChunk = chunk => controller.enqueue(chunk)
          endUpload = () => controller.close()
        },
      })
      let signal: AbortSignal | undefined
      fetchMock.mockImplementation(async (_input, init) => {
        signal = init?.signal ?? undefined
        // Read the upload like the browser does, then wait like a server that answers after the body ends.
        const reader = (init?.body as ReadableStream<Uint8Array>).getReader()
        let chunk = await reader.read()
        while (!chunk.done)
          chunk = await reader.read()
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal?.reason), { once: true })
        })
      })

      const pending = withCredentials()('https://api.example/audio/transcriptions/stream', { method: 'POST', body })
      void pending.catch(() => {})
      sendChunk(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(120_000)
      expect(signal?.aborted).toBe(false)

      endUpload()
      await vi.advanceTimersByTimeAsync(75_000)
      await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
    }
    finally {
      vi.useRealTimers()
    }
  })
})
