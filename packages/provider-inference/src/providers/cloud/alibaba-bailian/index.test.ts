import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerAlibabaBailian, providerAlibabaBailianIntl } from '.'
import { getGenerationProvider } from '../../../types'

/** Sends one request and returns its body. The stub ends the stream at once. */
async function requestBodyOf(
  config: Parameters<typeof providerAlibabaBailian.createProvider>[0],
  provider: typeof providerAlibabaBailian | typeof providerAlibabaBailianIntl = providerAlibabaBailian,
) {
  let body: Record<string, unknown> | undefined
  vi.stubGlobal('fetch', vi.fn(async (request: Request) => {
    body = JSON.parse(await request.clone().text()) as Record<string, unknown>
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' }, status: 200 })
  }))
  const inference = getGenerationProvider(await provider.createProvider(config))
  if (!inference)
    throw new Error('Expected a generation provider')
  const request = inference.generation('qwen-plus')
  await request.model({ input: 'ping' })
  return { body: body ?? {}, request }
}

describe('alibaba Cloud Bailian web search', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('turns on search in Chat Completions requests by default, in both regions', async () => {
    for (const provider of [providerAlibabaBailian, providerAlibabaBailianIntl]) {
      const { body, request } = await requestBodyOf({ apiKey: 'sk-test' }, provider)
      expect(request.protocol).toBe('chat-completions')
      expect(body).toMatchObject({ enable_search: true })
    }
  })

  it('declares the search tool on Responses', async () => {
    const { request } = await requestBodyOf({ apiKey: 'sk-test', api: 'responses' })
    expect(request).toMatchObject({ protocol: 'responses', webSearch: { type: 'web_search' } })
  })

  it('sends no search when the user turns it off or uses another endpoint', async () => {
    for (const config of [{ apiKey: 'sk-test', webSearch: false }, { apiKey: 'sk-test', baseUrl: 'https://proxy.example.com/v1' }]) {
      const { body } = await requestBodyOf(config)
      expect(body).not.toHaveProperty('enable_search')
    }
  })
})
