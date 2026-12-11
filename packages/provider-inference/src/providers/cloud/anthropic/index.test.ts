import type { Message } from '@xsai/text'

import type { ChatProvider, ProviderExtraMethods, ProviderInstance, ProviderTranslator } from '../../../types'

import { generateText } from '@xsai/text'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerAnthropic } from '.'

interface WireBlock {
  cache_control?: { type: string }
  text?: string
  type: string
}

interface WireBody {
  cache_control?: { type: string }
  messages: Array<{ content: WireBlock[], role: string }>
  system?: WireBlock[]
  thinking?: { type: string }
}

/** Sends the input once and returns the request body. The stub answers with an error, so no reply is parsed. */
async function requestBodyOf(input: Message[]): Promise<WireBody> {
  const requests: Request[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(url, init))
    return new Response('{"type":"error","error":{"type":"api_error","message":"stop"}}', { status: 400 })
  }))
  const provider = await providerAnthropic.createProvider({ apiKey: 'sk-test', baseUrl: 'https://api.example.com/v1/' }) as ChatProvider
  const generation = provider.chat('claude-opus-5-5')
  await expect(generateText(generation.model, { ...generation.config, input })).rejects.toThrow()
  return await requests[0].json() as WireBody
}

/** The text of each block with a breakpoint, in request order. */
function breakpointsOf(body: WireBody) {
  return [...body.system ?? [], ...body.messages.flatMap(message => message.content)]
    .filter(block => block.cache_control !== undefined)
    .map(block => block.text)
}

describe('providerAnthropic prompt caching', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('caches the system prompt, the history before the current turn, and the whole request', async () => {
    const body = await requestBodyOf([
      { role: 'system', content: 'You are Iru.' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] },
      { role: 'user', content: [{ type: 'text', text: 'How are you?' }, { type: 'text', text: 'Runtime context' }] },
    ])

    expect(breakpointsOf(body)).toEqual(['You are Iru.', 'Hi there'])
    expect(body.cache_control).toEqual({ type: 'ephemeral' })
    // The cache option merges into the provider options, so the thinking of the model stays.
    expect(body.thinking?.type).toBe('adaptive')
  })

  it('puts the history breakpoint on the last text before the turn when later messages have no text', async () => {
    const body = await requestBodyOf([
      { role: 'system', content: 'You are Iru.' },
      { role: 'user', content: 'Check the weather' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool-call', callId: 'call-1', name: 'weather', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', callId: 'call-1', output: 'Sunny' }] },
      { role: 'user', content: 'Thanks' },
    ])

    expect(breakpointsOf(body)).toEqual(['You are Iru.', 'Checking'])
  })

  it('leaves the parts of the input unchanged, because the next step of the turn sends them again', async () => {
    const input: Message[] = [
      { role: 'system', content: [{ type: 'text', text: 'You are Iru.' }] },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] },
      { role: 'user', content: 'How are you?' },
    ]
    const before = structuredClone(input)

    await requestBodyOf(input)

    expect(input).toEqual(before)
  })

  it('puts no breakpoint on empty text, which the API rejects', async () => {
    const body = await requestBodyOf([
      { role: 'system', content: [{ type: 'text', text: 'You are Iru.' }, { type: 'text', text: '' }] },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] },
      { role: 'assistant', content: [{ type: 'text', text: ' ' }] },
      { role: 'user', content: 'How are you?' },
    ])

    expect(breakpointsOf(body)).toEqual(['You are Iru.', 'Hi there'])
  })

  it('puts no history breakpoint inside the first turn', async () => {
    const body = await requestBodyOf([
      { role: 'system', content: 'You are Iru.' },
      { role: 'user', content: 'Check the weather' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool-call', callId: 'call-1', name: 'weather', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'tool-result', callId: 'call-1', output: 'Sunny' }] },
    ])

    expect(breakpointsOf(body)).toEqual(['You are Iru.'])
    expect(body.cache_control).toEqual({ type: 'ephemeral' })
  })
})

const mockT = vi.fn((key: string) => key) as ProviderTranslator

interface TestConfig { apiKey?: string, baseUrl?: string }

const config = {
  apiKey: 'test-key',
  baseUrl: 'https://api.example.com/v1/',
} satisfies TestConfig

const provider: ProviderInstance = {
  model: () => ({
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
  }),
} as ProviderInstance

const providerExtra: ProviderExtraMethods<TestConfig> = {}

async function getConnectivityValidator() {
  const validators = await Promise.all(
    (providerAnthropic.validators?.validateProvider ?? []).map(create => create({ t: mockT })),
  )
  const connectivity = validators.find(validator => validator.id === 'openai-compatible:check-connectivity')

  if (!connectivity)
    throw new Error('Anthropic must expose the openai-compatible connectivity validator')

  return connectivity
}

describe('providerAnthropic connectivity validation', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 200 })))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('requests the models endpoint with the documented Anthropic headers', async () => {
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(fetch).toHaveBeenCalledWith('https://api.example.com/v1/models', expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'Authorization': 'Bearer test-key',
      }),
    }))
  })

  // https://github.com/moeru-ai/airi/issues/3765
  // ROOT CAUSE:
  //
  // The validators sent no `anthropic-version`, so the models endpoint answered HTTP 400.
  // Only HTTP 500 and above failed, so a wrong key passed too.
  //
  // if (response.status >= 500) { errors.push(...) }
  //
  // We send `anthropic-version` and fail this provider on a rejected request.
  // if (connectivityFailureStatus(response.status)) { errors.push(...) }
  it('fails the connectivity check when the models endpoint rejects the key (Issue #3765)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'invalid x-api-key' } }), { status: 401 }),
    ))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed: HTTP 401')
  })

  // https://github.com/moeru-ai/airi/issues/3765
  it('fails the connectivity check when the models endpoint rejects the request (Issue #3765)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'anthropic-version: header is required' } }), { status: 400 }),
    ))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed: HTTP 400')
  })

  it('keeps the connectivity check green for a healthy models answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), { status: 200 }),
    ))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(result.reason).toBe('')
  })

  // A gateway in front of the provider can serve chat without a models route, and a rate limit
  // is not a key problem. Neither answer proves that the key is wrong.
  it.each([404, 429])('keeps the connectivity check green on HTTP %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status })))
    const validator = await getConnectivityValidator()

    const result = await validator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
  })
})
