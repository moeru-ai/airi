import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerAlibabaBailian, providerAlibabaBailianIntl } from '.'
import { getGenerationProvider } from '../../../types'

/** Sends one request with the model of the request, or with its search model, and returns the body. */
async function requestBodyOf(
  config: Parameters<typeof providerAlibabaBailian.createProvider>[0],
  provider: typeof providerAlibabaBailian | typeof providerAlibabaBailianIntl = providerAlibabaBailian,
) {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal('fetch', vi.fn(async (request: Request) => {
    bodies.push(JSON.parse(await request.clone().text()) as Record<string, unknown>)
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' }, status: 200 })
  }))
  const inference = getGenerationProvider(await provider.createProvider(config))
  if (!inference)
    throw new Error('Expected a generation provider')
  const request = inference.generation('qwen-plus')
  await request.model({ input: 'ping' })
  if (request.protocol === 'chat-completions' && request.searchModel)
    await request.searchModel({ input: 'ping' })
  return { body: bodies[0] ?? {}, searchBody: bodies[1], request }
}

describe('alibaba Cloud Bailian web search', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('gives Chat Completions requests a search model by default, in both regions', async () => {
    for (const provider of [providerAlibabaBailian, providerAlibabaBailianIntl]) {
      const { body, searchBody, request } = await requestBodyOf({ apiKey: 'sk-test' }, provider)
      expect(request.protocol).toBe('chat-completions')
      // The plain model stays without search, so requests that turn provider tools off never search.
      expect(body).not.toHaveProperty('enable_search')
      expect(searchBody).toMatchObject({ enable_search: true })
    }
  })

  it('declares the search tool on Responses', async () => {
    const { request } = await requestBodyOf({ apiKey: 'sk-test', api: 'responses' })
    expect(request).toMatchObject({ protocol: 'responses', webSearch: { type: 'web_search' } })
  })

  it('has no search model when the user turns search off or uses another endpoint', async () => {
    for (const config of [{ apiKey: 'sk-test', webSearch: false }, { apiKey: 'sk-test', baseUrl: 'https://proxy.example.com/v1' }]) {
      const { request, searchBody } = await requestBodyOf(config)
      expect(request).not.toHaveProperty('searchModel')
      expect(searchBody).toBeUndefined()
    }
  })
})
