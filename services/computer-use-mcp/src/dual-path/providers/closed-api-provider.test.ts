import type { DecisionInputSnapshot } from '../types'

import { describe, expect, it, vi } from 'vitest'

import {
  ClosedApiProvider,
  createClosedApiProviderFromEnv,
  resolveChatCompletionsUrl,
} from './closed-api-provider'

function makeSnapshot(overrides?: Partial<DecisionInputSnapshot>): DecisionInputSnapshot {
  const candidates = overrides?.candidates ?? [
    { key: 'X', actionKind: 'observe', label: 'Inspect order_1', targetId: 'order_1' },
    { key: 'Y', actionKind: 'mutate', label: 'Write order_1', targetId: 'order_1' },
  ]
  return {
    scope: {
      project: 'airi-dual-path',
      session: 'unit-test',
      generation: 1,
      task: 'verify-order-1',
    },
    revision: {
      intent: 1,
      evidence: 1,
      policy: 1,
      preference: 0,
      throughSeq: 1,
    },
    systemPrompt: 'Choose one candidate key only.',
    userPrompt: 'Pick the next step for order_1.',
    obligation: {
      kind: 'verified_write',
      targetId: 'order_1',
      status: 'open',
      missing: ['readback'],
    },
    evidence: [],
    candidates,
    allowedKeys: overrides?.allowedKeys ?? candidates.map(c => c.key),
    missing: ['readback'],
    conflictBetweenVisibleSources: false,
    inputFingerprint: 'fp-test-1',
    ...overrides,
  }
}

describe('resolveChatCompletionsUrl', () => {
  it('normalizes bare host, /v1, /v1/, and custom prefixes without duplicating /v1', () => {
    expect(resolveChatCompletionsUrl('https://api.openai.com')).toBe('https://api.openai.com/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://api.openai.com/')).toBe('https://api.openai.com/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://example.com/v1/')).toBe('https://example.com/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://example.com/proxy')).toBe('https://example.com/proxy/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://example.com/proxy/v1/')).toBe('https://example.com/proxy/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://example.com/proxy/v1/chat/completions/')).toBe('https://example.com/proxy/v1/chat/completions')
  })

  it('handles real online OpenAI-compatible provider versioned endpoints without duplicating /v1', () => {
    expect(resolveChatCompletionsUrl('https://generativelanguage.googleapis.com/v1beta/openai')).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect(resolveChatCompletionsUrl('https://generativelanguage.googleapis.com/v1beta/openai/')).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect(resolveChatCompletionsUrl('https://ark.cn-beijing.volces.com/api/v3')).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions')
    expect(resolveChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4')).toBe('https://open.bigmodel.cn/api/paas/v4/chat/completions')
    expect(resolveChatCompletionsUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://openrouter.ai/api/v1')).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(resolveChatCompletionsUrl('https://api.deepseek.com')).toBe('https://api.deepseek.com/v1/chat/completions')
  })
})

describe('closedApiProvider', () => {
  it('sends Authorization: Bearer <key> header and normalized URL', async () => {
    let seenUrl = ''
    let seenHeaders: Record<string, string> = {}

    const provider = new ClosedApiProvider({
      baseUrl: 'https://example.com/v1/',
      apiKey: 'sk-test-secret',
      model: 'gpt-4o-mini',
      fetchImpl: async (url, init) => {
        seenUrl = String(url)
        seenHeaders = (init?.headers ?? {}) as Record<string, string>
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'X' } }],
        }), { status: 200 })
      },
    })

    const proposal = await provider.propose(makeSnapshot())
    expect(proposal.candidateKey).toBe('X')
    expect(seenUrl).toBe('https://example.com/v1/chat/completions')
    expect(seenHeaders.Authorization).toBe('Bearer sk-test-secret')
    expect(seenHeaders['Content-Type']).toBe('application/json')
  })

  it('omits Authorization header when apiKey is not provided', async () => {
    let seenHeaders: Record<string, string> = {}

    const provider = new ClosedApiProvider({
      baseUrl: 'https://example.com',
      model: 'gpt-4o-mini',
      fetchImpl: async (_url, init) => {
        seenHeaders = (init?.headers ?? {}) as Record<string, string>
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'X' } }],
        }), { status: 200 })
      },
    })

    await provider.propose(makeSnapshot())
    expect(seenHeaders.Authorization).toBeUndefined()
  })

  it('retries transient 429 and 503 responses and succeeds on retry', async () => {
    const statuses = [429, 503, 200]
    let attempts = 0

    const provider = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-retry',
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBackoffMs: 1,
      fetchImpl: async () => {
        const status = statuses[attempts] ?? 200
        attempts += 1
        if (status === 200) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Y' } }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ error: { message: `transient ${status}` } }), { status })
      },
    })

    const proposal = await provider.propose(makeSnapshot())
    expect(attempts).toBe(3)
    expect(proposal.candidateKey).toBe('Y')
  })

  it('stops retrying after maxRetries and throws HTTP error', async () => {
    let attempts = 0

    const provider = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-fail',
      model: 'gpt-4o-mini',
      maxRetries: 1,
      retryBackoffMs: 1,
      fetchImpl: async () => {
        attempts += 1
        return new Response(JSON.stringify({ error: { message: 'bad gateway' } }), { status: 502 })
      },
    })

    await expect(provider.propose(makeSnapshot())).rejects.toThrow(/HTTP 502: bad gateway/)
    expect(attempts).toBe(2)
  })

  it('aborts cleanly on AbortSignal before request and during retry backoff', async () => {
    const preAborted = new AbortController()
    preAborted.abort(new Error('caller_cancelled'))
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }))

    const provider1 = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-abort',
      model: 'gpt-4o-mini',
      fetchImpl: fetchSpy,
    })

    await expect(provider1.propose(makeSnapshot(), preAborted.signal)).rejects.toThrow(/caller_cancelled/)
    expect(fetchSpy).not.toHaveBeenCalled()

    const backoffController = new AbortController()
    let calls = 0
    const provider2 = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-abort',
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBackoffMs: 500,
      fetchImpl: async () => {
        calls += 1
        setTimeout(() => backoffController.abort(new Error('aborted_during_backoff')), 10)
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
      },
    })

    const startedAt = performance.now()
    await expect(provider2.propose(makeSnapshot(), backoffController.signal)).rejects.toThrow(/aborted_during_backoff/)
    const elapsedMs = performance.now() - startedAt
    expect(calls).toBe(1)
    expect(elapsedMs).toBeLessThan(400)
  })

  it('creates provider from env vars and returns undefined when no API key is configured', async () => {
    expect(createClosedApiProviderFromEnv({})).toBeUndefined()
    expect(createClosedApiProviderFromEnv({ AIRI_CLOSED_API_KEY: '   ' })).toBeUndefined()

    const seenUrls: string[] = []
    const seenAuth: string[] = []
    const seenModels: string[] = []
    const fakeFetch: typeof fetch = async (url, init) => {
      seenUrls.push(String(url))
      seenAuth.push(String((init?.headers as Record<string, string>).Authorization))
      seenModels.push(String((JSON.parse(String(init?.body)) as { model: string }).model))
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'X' } }],
      }), { status: 200 })
    }

    const fromAiri = createClosedApiProviderFromEnv(
      {
        AIRI_CLOSED_API_BASE_URL: 'https://airi.proxy/v1/',
        AIRI_CLOSED_API_KEY: 'airi-key',
        AIRI_CLOSED_API_MODEL: 'custom-airi-model',
        OPENAI_API_KEY: 'openai-fallback-key',
      },
      { fetchImpl: fakeFetch },
    )
    expect(fromAiri).toBeInstanceOf(ClosedApiProvider)
    await fromAiri!.propose(makeSnapshot())

    const fromOpenAi = createClosedApiProviderFromEnv(
      {
        OPENAI_API_KEY: 'openai-key',
      },
      { fetchImpl: fakeFetch },
    )
    expect(fromOpenAi).toBeInstanceOf(ClosedApiProvider)
    await fromOpenAi!.propose(makeSnapshot())

    expect(seenUrls).toEqual([
      'https://airi.proxy/v1/chat/completions',
      'https://api.openai.com/v1/chat/completions',
    ])
    expect(seenAuth).toEqual(['Bearer airi-key', 'Bearer openai-key'])
    expect(seenModels).toEqual(['custom-airi-model', 'gpt-4o-mini'])
  })

  it('enforces strict allowedKeys rejection for out-of-bounds and multi-write responses', async () => {
    const outOfBounds = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-strict',
      model: 'gpt-4o-mini',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'Z' } }],
      }), { status: 200 }),
    })
    await expect(outOfBounds.propose(makeSnapshot())).rejects.toThrow(/malformed_candidate_response|invalid_candidate_key/)

    const restrictedSnapshot = makeSnapshot({
      candidates: [
        { key: 'X', actionKind: 'observe', label: 'Observe' },
        { key: 'Y', actionKind: 'mutate', label: 'Mutate' },
      ],
      allowedKeys: ['X'],
    })
    const forbiddenKey = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-strict',
      model: 'gpt-4o-mini',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'Y' } }],
      }), { status: 200 }),
    })
    await expect(forbiddenKey.propose(restrictedSnapshot)).rejects.toThrow(/invalid_candidate_key:Y/)

    const multiWrite = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-strict',
      model: 'gpt-4o-mini',
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ message: { content: '{"candidateKeys":["X","Y"]}' } }],
      }), { status: 200 }),
    })
    await expect(multiWrite.propose(makeSnapshot())).rejects.toThrow(/multi_candidate_not_allowed/)
  })

  it('parses and exposes optional token usage telemetry via getLastUsage()', async () => {
    let call = 0
    const provider = new ClosedApiProvider({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-usage',
      model: 'gpt-4o-mini',
      fetchImpl: async () => {
        call += 1
        if (call === 1) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'X' } }],
            usage: {
              prompt_tokens: 120,
              completion_tokens: 2,
              total_tokens: 122,
            },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'X' } }],
        }), { status: 200 })
      },
    })

    expect(provider.getLastUsage()).toBeUndefined()

    await provider.propose(makeSnapshot())
    const usage = provider.getLastUsage()
    expect(usage).toEqual({
      promptTokens: 120,
      completionTokens: 2,
      totalTokens: 122,
    })

    // Returned object is a defensive copy
    if (usage)
      usage.totalTokens = 999
    expect(provider.getLastUsage()?.totalTokens).toBe(122)

    // Cleared if subsequent response omits usage
    await provider.chat([{ role: 'user', content: 'ping' }])
    expect(provider.getLastUsage()).toBeUndefined()
  })
})
