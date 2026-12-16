import { describe, expect, it, vi } from 'vitest'

import { createOpenAiInputTokenCounter } from './context-token-counters'

describe('openAI Responses count', () => {
  it('forwards the projected input, tool settings, and configured request headers', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ input_tokens: 11 })))
    const counter = createOpenAiInputTokenCounter({
      fetch: fetchImpl,
      apiKey: 'test-key',
      baseURL: new URL('https://api.example.com/v1/'),
      model: 'gpt-test',
      headers: { 'authorization': 'Bearer fixture-override', 'OpenAI-Project': 'fixture-project' },
    })
    const payload = {
      input: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', name: 'observe', parameters: { type: 'object' } }],
      reasoning: { effort: 'medium' },
      tool_choice: { type: 'function', name: 'observe' },
    }

    await expect(counter.countInputTokens(payload)).resolves.toBe(11)

    expect(fetchImpl).toHaveBeenCalledOnce()
    const [url, request] = fetchImpl.mock.calls[0]
    expect(String(url)).toBe('https://api.example.com/v1/responses/input_tokens')
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer fixture-override')
    expect(new Headers(request?.headers).get('openai-project')).toBe('fixture-project')
    expect(JSON.parse(String(request?.body))).toEqual({ model: 'gpt-test', ...payload })
  })

  it('does not send a Chat Completions projection to the native count endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const counter = createOpenAiInputTokenCounter({
      fetch: fetchImpl,
      apiKey: 'test-key',
      baseURL: 'https://api.example.com/v1/',
      model: 'gpt-test',
    })

    await expect(counter.countInputTokens({ messages: [{ role: 'user', content: 'hello' }] })).rejects.toThrow('Responses input payload')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
