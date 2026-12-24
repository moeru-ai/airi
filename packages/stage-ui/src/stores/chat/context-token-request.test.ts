import type { GenerationRequest } from '@proj-airi/provider-inference'

import { createOpenAICompatibleProvider } from '@proj-airi/provider-inference'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { selectContextTokenCounter } from './context-token-request'

function request(protocol: Parameters<typeof createOpenAICompatibleProvider>[0]['protocol'], baseURL = 'https://api.example.com/v1'): GenerationRequest {
  return createOpenAICompatibleProvider({ apiKey: 'test-key', baseURL, protocol }).generation('gpt-test')
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('selectContextTokenCounter', () => {
  it('counts OpenAI Responses input and skips OpenAI-compatible chat', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ input_tokens: 4 }), { status: 200 }))
    vi.stubGlobal('fetch', fetchImpl)
    const responsesCounter = selectContextTokenCounter({
      providerId: 'openai',
      model: 'gpt-test',
      request: request('responses'),
    })
    const compatible = selectContextTokenCounter({
      providerId: 'openai-compatible',
      model: 'gpt-test',
      request: request('chat-completions'),
    })
    const chatCounter = selectContextTokenCounter({
      providerId: 'openai',
      model: 'gpt-test',
      request: request('chat-completions'),
    })

    await expect(responsesCounter?.countInputTokens({ input: [{ role: 'user', content: 'hello' }] })).resolves.toBe(4)
    expect(responsesCounter?.capability).toBe('openai-responses-input-tokens')
    expect(compatible).toBeUndefined()
    expect(chatCounter).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('leaves native counts off for the Anthropic and Gemini Chat Completions endpoints', () => {
    const fetchImpl = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchImpl)
    for (const providerId of ['anthropic', 'google-generative-ai']) {
      expect(selectContextTokenCounter({
        providerId,
        model: 'fixture-model',
        request: request('chat-completions'),
      })).toBeUndefined()
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
