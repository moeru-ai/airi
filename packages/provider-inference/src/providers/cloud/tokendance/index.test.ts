import { generateText, tool } from '@xsai/text'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getDefinedProvider, getValidatorsOfProvider, isGenerationProvider, validateProvider } from '../../../index'
import { providerTokenDance } from './index'

const config = { apiKey: ' test-key ' }
const context = { t: (key: string) => key }

afterEach(() => vi.unstubAllGlobals())

describe('tokendance', () => {
  it('uses Chat Completions and filters the public catalog without sending credentials', async () => {
    const provider = getDefinedProvider('tokendance')
    const client = await provider?.createProvider(config)
    if (!client || !('chat' in client))
      throw new Error('Missing chat provider')

    const chat = client.chat('example')
    expect(chat.protocol).toBe('chat-completions')
    expect(chat.config.baseURL).toBe('https://tokendance.space/gateway/v1/')
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      { id: 'example', supported_protocols: ['openai:chat-completions'], context_length: 8192 },
      { id: 'speech', supported_protocols: ['openai:audio-speech'] },
      { id: 'mimo-v2.5-tts', supported_protocols: ['openai:chat-completions'] },
      { id: 'unknown', supported_protocols: null },
    ] }))
    vi.stubGlobal('fetch', request)
    const models = await providerTokenDance.extraMethods?.listModels?.(config, client)
    expect(models).toEqual([{ id: 'example', name: 'example', provider: 'tokendance', contextLength: 8192 }])
    expect(request.mock.calls[0][0]).toBe('https://tokendance.space/gateway/v1/models')
    expect(request.mock.calls[0][1]?.headers).toBeUndefined()
  })

  // https://api-docs.deepseek.com/guides/tool_calls/
  // DeepSeek rejects a request that mixes strict tools with tools that accept optional arguments.
  it.each([
    ['deepseek-v4.1-flash', 'generation', false, false],
    ['deepseek-v4.1-flash-1217', 'chat', undefined, false],
    ['deepseek-v4-pro', 'generation', true, true],
    ['glm-5.4', 'generation', false, true],
  ] as const)('sends compatible tool schemas to %s via %s', async (model, method, strict, expected) => {
    const requests: Request[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(url, init))
      const chunk = { choices: [{ index: 0, delta: { content: 'pong' }, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }))
    const client = await providerTokenDance.createProvider(config)
    if (!('chat' in client) || !isGenerationProvider(client))
      throw new Error('Missing chat provider')

    const inputSchema = { type: 'object' as const, properties: {}, required: [], additionalProperties: false }
    const tools = [
      tool({ name: 'read', inputSchema, strict: true }),
      tool({ name: 'send', inputSchema, strict }),
    ]
    const request = client[method](model)
    await generateText(request.model, { input: 'ping', tools, toolChoice: 'auto' })

    expect(requests).toHaveLength(1)
    expect(requests[0].headers.get('X-App-URL')).toBe('https://airi.moeru.ai')
    expect(await requests[0].json()).toMatchObject({
      model,
      tool_choice: 'auto',
      tools: [
        { function: { name: 'read', parameters: inputSchema, strict: expected } },
        { function: { name: 'send', parameters: inputSchema, strict: strict ?? false } },
      ],
    })
    expect(tools[0].strict).toBe(true)
  })

  // https://github.com/moeru-ai/airi/pull/4010#discussion_r5098058536
  // ROOT CAUSE:
  // Background validation creates a client even when validationRequiredWhen returns false.
  // Calling config.apiKey.trim() then fails for {}. Check the config before creating the client.
  it.each([{}, { apiKey: '' }, { apiKey: '   ' }])('stops before provider checks for an unfinished config %j (PR #4010)', async (initial) => {
    const request = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', request)
    const definition = getDefinedProvider('tokendance')!
    const plan = await getValidatorsOfProvider({ definition, config: initial, schemaDefaults: {}, contextOptions: context })
    expect(plan.shouldValidate).toBe(false)

    const onValidatorStart = vi.fn()
    const steps = await validateProvider(plan, context, { onValidatorStart })
    expect(steps[0]).toMatchObject({ kind: 'config', status: 'invalid', reason: 'Enter a TokenDance API key.' })
    expect(onValidatorStart).toHaveBeenCalledTimes(1)
    expect(request).not.toHaveBeenCalled()
  })

  it('can create a client before the settings form supplies a key', async () => {
    const definition = getDefinedProvider('tokendance')!
    const client = await definition.createProvider({})
    expect(isGenerationProvider(client)).toBe(true)
  })

  it.each([
    [401, {}, 'invalid'],
    [200, {}, 'invalid'],
    [200, { effective_rpm: 60 }, 'valid'],
  ] as const)('checks credentials separately from the public catalog (%i, %j)', async (status, body, expected) => {
    const request = vi.fn<typeof fetch>(async url => String(url).endsWith('/models')
      ? Response.json({ data: [{ id: 'example', supported_protocols: ['openai:chat-completions'] }] })
      : Response.json(body, { status }))
    vi.stubGlobal('fetch', request)

    const definition = getDefinedProvider('tokendance')!
    const plan = await getValidatorsOfProvider({ definition, config, schemaDefaults: {}, contextOptions: context })
    expect(plan.shouldValidate).toBe(true)
    const steps = await validateProvider(plan, context)
    expect(steps).toMatchObject([
      { id: 'tokendance:check-config', status: 'valid' },
      { id: 'tokendance:check-key', status: expected },
      { id: 'openai-compatible:check-model-list', status: 'valid' },
    ])
    expect(request).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledWith('https://tokendance.space/portal/api/v1/key', expect.objectContaining({
      headers: { Authorization: 'Bearer test-key' },
      redirect: 'error',
    }))
  })
})
