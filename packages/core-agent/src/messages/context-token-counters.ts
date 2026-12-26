import type { ContextTokenCounter } from './context-token-usage'

interface CounterOptions {
  fetch: (url: URL, init: RequestInit) => Promise<Response>
  apiKey?: string
  headers?: HeadersInit
  baseURL: string | URL
  model: string
}

export function toOpenAiInputTokenBody(model: string, payload: unknown) {
  if (!payload || typeof payload !== 'object' || !('input' in payload) || !Array.isArray(payload.input))
    return undefined

  const request = payload as Record<string, unknown>
  return {
    model,
    input: request.input,
    tools: request.tools,
    reasoning: request.reasoning,
    tool_choice: request.tool_choice,
  }
}

/** Counts the input of an OpenAI Responses request with its own provider. */
export function createOpenAiInputTokenCounter(options: CounterOptions): ContextTokenCounter {
  const url = new URL(options.baseURL)
  url.pathname = `${url.pathname.replace(/\/$/u, '')}/responses/input_tokens`
  const headers = new Headers(options.headers)
  if (!headers.has('authorization') && options.apiKey)
    headers.set('authorization', `Bearer ${options.apiKey}`)
  headers.set('content-type', 'application/json')

  return {
    capability: 'openai-responses-input-tokens',
    cacheScope: url.origin + url.pathname,
    async countInputTokens(payload, signal) {
      const body = toOpenAiInputTokenBody(options.model, payload)
      if (!body)
        throw new Error('The token count needs a Responses input payload.')

      const response = await options.fetch(url, {
        method: 'POST',
        signal,
        headers,
        body: JSON.stringify(body),
      })
      if (!response.ok)
        throw new Error(`Token count failed with HTTP ${response.status}.`)

      const data: unknown = await response.json()
      if (!data || typeof data !== 'object' || !('input_tokens' in data)
        || typeof data.input_tokens !== 'number' || !Number.isSafeInteger(data.input_tokens) || data.input_tokens < 0) {
        throw new Error('The token count response did not include a token total.')
      }
      return data.input_tokens
    },
  }
}
