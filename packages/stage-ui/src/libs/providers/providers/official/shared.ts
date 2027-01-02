import type { HostedWebSearch } from '@proj-airi/provider-inference'
import type { HttpOptions } from '@xsai/shared'

import { createOpenAICompatibleProvider } from '@proj-airi/provider-inference'
import { fetchWithResponseTimeout, GENERATION_RESPONSE_TIMEOUT_MS } from '@proj-airi/stage-shared/request-timeout'
import { isAfter } from 'date-fns'
import { getActivePinia } from 'pinia'

import { getAuthToken } from '../../../../libs/auth'
import { getAuthSessionBackend } from '../../../../libs/auth-backend'
import { authedFetch } from '../../../../libs/auth-fetch'
import { SERVER_URL } from '../../../../libs/server'
import { useAuthStore } from '../../../../stores/auth'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { AIRI_CHAT_SESSION_ID_HEADER } from '../../../product-signals/headers'

export const OFFICIAL_ICON = 'i-solar:star-bold-duotone'

/** Passes a request body through and resolves `ended` when the body ends, fails, or is cancelled. */
function trackUploadEnd(body: ReadableStream<Uint8Array>): { body: ReadableStream<Uint8Array>, ended: Promise<void> } {
  let markEnded: () => void = () => {}
  const ended = new Promise<void>(resolve => markEnded = resolve)
  const reader = body.getReader()
  return {
    ended,
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
            markEnded()
            return
          }
          controller.enqueue(value)
        }
        catch (error) {
          controller.error(error)
          markEnded()
        }
      },
      async cancel(reason) {
        markEnded()
        await reader.cancel(reason)
      },
    }),
  }
}

/**
 * Builds the fetch of the official generation providers: chat, speech, and transcription.
 *
 * Each request waits {@link GENERATION_RESPONSE_TIMEOUT_MS} for the response headers. A streamed body has no limit.
 */
export function withCredentials() {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const activePinia = getActivePinia()
    // A chat request names its own session. A background turn must not take the session that is open in the UI.
    const chatSession = !headers.has(AIRI_CHAT_SESSION_ID_HEADER) && activePinia ? useChatSessionStore() : null
    if (chatSession?.activeSessionId)
      headers.set(AIRI_CHAT_SESSION_ID_HEADER, chatSession.activeSessionId)

    const requestInit = {
      ...init,
      headers,
      credentials: 'omit',
    } as RequestInit & { duplex?: 'half' }

    // NOTICE:
    // Safari and Firefox cannot upload a ReadableStream with native fetch.
    // Buffer only here so custom transports receive live audio.
    // Source: https://developer.mozilla.org/en-US/docs/Web/API/Request/duplex
    // Remove when all supported browsers expose Request.prototype.duplex.
    if (init?.body instanceof ReadableStream && !('duplex' in Request.prototype)) {
      requestInit.body = await new Response(init.body).arrayBuffer()
      delete requestInit.duplex
    }
    else if (init?.body instanceof ReadableStream) {
      const backend = getAuthSessionBackend()
      requestInit.duplex = 'half'
      const body = init.body
      // Chromium answers a half-duplex upload only after the body ends. A live microphone upload can last
      // minutes, so the response deadline starts when the upload ends.
      const sendUpload = () => {
        const upload = trackUploadEnd(body)
        return fetchWithResponseTimeout(globalThis.fetch, input, { ...requestInit, body: upload.body }, GENERATION_RESPONSE_TIMEOUT_MS, { startAfter: upload.ended })
      }
      if (backend?.mode === 'cookie') {
        requestInit.credentials = 'include'
        return sendUpload()
      }
      // ReadableStream bodies cannot be replayed on 401, so refresh an expired token before sending.
      const authStore = activePinia ? useAuthStore() : null
      let token: string | null
      if (backend && authStore) {
        const version = authStore.sessionVersion
        token = await backend.getAccessToken(version)
        if (version !== authStore.sessionVersion) {
          void init.body.cancel().catch(() => {})
          return new Response(null, { status: 401, statusText: 'Session changed before request' })
        }
      }
      else {
        token = authStore ? authStore.token : getAuthToken()
        if (authStore?.tokenExpiry !== null && authStore?.tokenExpiry !== undefined && !isAfter(authStore.tokenExpiry, new Date()) && authStore.refreshToken) {
          const version = authStore.sessionVersion
          const refreshed = await authStore.refreshTokenNow(version)
          if (version !== authStore.sessionVersion) {
            void init.body.cancel().catch(() => {})
            return new Response(null, { status: 401, statusText: 'Session changed before request' })
          }
          token = refreshed ?? authStore.token
        }
      }
      if (token)
        headers.set('Authorization', `Bearer ${token}`)
      return sendUpload()
    }

    if (activePinia)
      return authedFetch(input, requestInit, { responseTimeoutMs: GENERATION_RESPONSE_TIMEOUT_MS })

    const token = getAuthToken()
    if (token)
      headers.set('Authorization', `Bearer ${token}`)
    return fetchWithResponseTimeout(globalThis.fetch, input, requestInit, GENERATION_RESPONSE_TIMEOUT_MS)
  }
}

/**
 * Adapts {@link withCredentials} to the xsAI v1 fetch signature `(request) => Promise<Response>`.
 * Speech and chat bodies are JSON. Multipart bodies keep their form data.
 */
export function withCredentialsFetch(): HttpOptions['fetch'] {
  const fetchWithCredentials = withCredentials()
  return async (request: Request) => {
    const init: RequestInit = {
      headers: request.headers,
      method: request.method,
      signal: request.signal,
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
      const contentType = request.headers.get('content-type') ?? ''
      init.body = contentType.includes('multipart/form-data')
        ? await request.clone().formData()
        : await request.clone().text()
    }
    return fetchWithCredentials(request.url, init)
  }
}

export function createOfficialOpenAIProvider(options: {
  protocol?: 'chat-completions' | 'responses'
  webSearch?: (baseURL: string | URL) => HostedWebSearch | undefined
} = {}) {
  return createOpenAICompatibleProvider({
    apiKey: '',
    baseURL: `${SERVER_URL}/api/v1/openai/`,
    fetch: withCredentialsFetch(),
    protocol: options.protocol,
    webSearch: options.webSearch,
  })
}

/**
 * Provider scoped to the audio surface (`/api/v1/audio/`). The OpenAI-compatible
 * provider builds upstream URLs as `<baseURL><resource>`, where `<resource>` is
 * e.g. `audio/speech`. We point baseURL at `/api/v1/` so the generated URL is
 * `/api/v1/audio/speech` — matching the audio routes mounted in app.ts after
 * they were split out of `/api/v1/openai/`.
 *
 * The returned provider exposes a v1 `.speech()` model factory so xsAI's
 * `generateSpeech()` can consume it directly.
 */
export function createOfficialAudioProvider() {
  return createOpenAICompatibleProvider({
    apiKey: '',
    baseURL: `${SERVER_URL}/api/v1/`,
    fetch: withCredentialsFetch(),
  })
}
