import type { ContextTokenCounter } from '@proj-airi/core-agent'
import type { GenerationRequest } from '@proj-airi/provider-inference'

import { createOpenAiInputTokenCounter } from '@proj-airi/core-agent'

export function selectContextTokenCounter(input: {
  providerId?: string
  request: GenerationRequest
  model: string
  headers?: HeadersInit
}): ContextTokenCounter | undefined {
  // The native count endpoint needs the same request format as generation.
  if (input.providerId !== 'openai' || input.request.protocol !== 'responses')
    return undefined

  const { apiKey, baseURL, fetch, headers: configured } = input.request.config
  const headers = new Headers(configured)
  new Headers(input.headers).forEach((value, name) => headers.set(name, value))
  if (!apiKey && !headers.has('authorization'))
    return undefined

  return createOpenAiInputTokenCounter({
    fetch: fetch ?? globalThis.fetch.bind(globalThis),
    apiKey,
    baseURL,
    model: input.model,
    headers,
  })
}
