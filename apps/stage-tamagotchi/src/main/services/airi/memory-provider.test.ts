import { getDefinedProvider, getGenerationProvider } from '@proj-airi/provider-inference'
import { describe, expect, it } from 'vitest'

import { ProviderCompletion, providerRoute } from './memory-provider'

const endpoint = 'http://127.0.0.1:39472/v1/chat/completions'
const text = 'What drink do I like?'
const messages = [{ role: 'user', content: text }]

function route(extra: Record<string, unknown>, url = endpoint, base = url.replace(/(?:chat\/completions|responses)(?:\?.*)?$/u, '')) {
  const body = JSON.stringify({ stream: true, model: 'example', messages, ...extra })
  return providerRoute({ selection: { provider: 'configured', model: 'example', base, protocol: url.includes('/responses') ? 'responses' : 'chat' }, endpoint: url, body, text, user: 'turn', generation: 'lease', headers: {} })
}

describe('direct provider exchange', () => {
  it('preserves ordinary desktop functions and excludes forced tool calls', () => {
    const tools = [{ type: 'function', function: { name: 'builtIn_drawCard' } }]
    const target = route({ tools })
    expect(target?.disclose).toBe(true)
    expect(JSON.parse(target!.candidate)).toHaveProperty('tools', tools)
    expect(route({ tools, tool_choice: 'required' })?.disclose).toBe(false)
    expect(route({ tools: [{ type: 'function', function: { name: 'get_weather' } }] })?.disclose).toBe(true)
    expect(route({ tools: [{ type: 'web_search' }] })?.disclose).toBe(false)
  })

  it('binds Responses string input to the active turn and preserves the original body', () => {
    const url = 'https://example.com/tenant/responses'
    const target = route({ messages: undefined, input: text }, url)
    expect(target?.disclose).toBe(true)
    expect(JSON.parse(target!.candidate).input).toBe(text)
    expect(route({ input: 'different' }, url)).toBeUndefined()
    expect(route({ input: text, previous_response_id: 'previous' }, url)?.disclose).toBe(false)
    expect(route({ messages: text })).toBeUndefined()
  })

  it('preserves Responses functions and refuses provider-managed tools', () => {
    const url = 'https://api.openai.com/v1/responses'
    const input = [{ role: 'user', content: [{ type: 'input_text', text }] }]
    const tools = [{ type: 'function', name: 'get_weather' }]
    const target = route({ input, tools }, url)
    expect(target?.route.protocol).toBe('responses')
    expect(target?.disclose).toBe(true)
    expect(JSON.parse(target!.candidate)).toHaveProperty('tools', tools)
    expect(route({ input, tools: [{ type: 'web_search' }] }, url)?.disclose).toBe(false)
    expect(route({ input, previous_response_id: 'previous' }, url)?.disclose).toBe(false)
  })

  it.each([
    'https://example.com/tenant/blue/chat/completions',
    'https://other.example.com/openai/v1/chat/completions',
    'http://127.0.0.1:18321/lab/a/chat/completions',
    'http://localhost:23821/second/b/chat/completions',
  ])('accepts a configured prefix at %s without changing options', (url) => {
    const target = route({ stream: false, temperature: 0.42 }, url)
    expect(target?.route.endpoint).toBe(url)
    expect(target?.disclose).toBe(true)
    expect(JSON.parse(target!.candidate)).toMatchObject({ stream: false, temperature: 0.42 })
  })

  it('requires a final answer for a JSON reply', async () => {
    const receipt = new ProviderCompletion()
    receipt.append(new TextEncoder().encode(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] })))
    expect(await receipt.finish('chat')).toBe('OK')
    expect(await receipt.finish('chat', true)).toBeUndefined()
  })

  it('matches saved chat text when Gemini streams an ACT marker across events', async () => {
    const receipt = new ProviderCompletion()
    for (const text of ['<|AC', 'T {"expression":null}|>', 'Try <tea>.']) {
      const candidate = { content: { parts: [{ text }] } }
      receipt.append(new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [candidate] })}\n\n`))
    }
    expect(await receipt.finish('gemini')).toBeUndefined()
    const end = { content: { parts: [{ text: '', thoughtSignature: 'signed' }] }, finishReason: 'STOP' }
    receipt.append(new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [end] })}\n\n`))
    expect(await receipt.finish('gemini')).toBe('Try <tea>.')
  })

  it('keeps native generation options and ignores thought parts', async () => {
    const body = JSON.stringify({ tools: [{ functionDeclarations: [{ name: 'local' }] }], contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { maxOutputTokens: 501 } })
    const base = 'https://example.com/v1beta/'
    const target = providerRoute({
      selection: { provider: 'configured', model: 'example', base, protocol: 'gemini' },
      endpoint: `${base}models/example:streamGenerateContent?alt=sse`,
      body,
      text,
      user: 'turn',
      generation: 'lease',
      headers: {},
    })
    expect(target).toMatchObject({ candidate: body, disclose: true, reserve: 501 })
    const receipt = new ProviderCompletion()
    const parts = [{ thought: true, text: 'private' }, { text: 'OK' }]
    receipt.append(new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }] })}\n\n`))
    expect(await receipt.finish('gemini')).toBe('OK')
  })

  it.each([
    ['http://127.0.0.1:18321/lab/a/', 'orchard-7', 'chat-completions'],
    ['http://localhost:23821/second/b', 'meadow/blue', 'chat-completions'],
    ['https://example.com/tenant/green/', 'willow:small', 'responses'],
  ])('checks the built-in compatible provider serializer at %s', async (baseUrl, model, api) => {
    const definition = getDefinedProvider('openai-compatible')!
    const provider = getGenerationProvider(await definition.createProvider({ baseUrl, api }))!
    const request = provider.generation(model)
    const protocol = request.protocol === 'responses' ? 'responses' : 'chat'
    const routes: ReturnType<typeof providerRoute>[] = []
    const send = request.withFetch!(async (wire) => {
      routes.push(providerRoute({
        selection: { base: String(request.config.baseURL), provider: definition.id, model, protocol },
        endpoint: wire.url,
        headers: Object.fromEntries(wire.headers),
        body: await wire.text(),
        text,
        generation: 'lease',
        user: 'turn',
      }))
      return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const stream = await send({ input: [{ role: 'user', content: text }] })
    await stream.cancel()
    expect(routes).toHaveLength(1)
    expect(routes[0]).toMatchObject({ route: { model, protocol }, disclose: true })
    expect(request.protocol).toBe(api)
  })

  it('validates completed Responses output across UTF-8 chunks', async () => {
    const receipt = new ProviderCompletion()
    const bytes = new TextEncoder().encode([
      'data: {"type":"response.output_text.delta","delta":"茶"}',
      'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message"}]}}',
    ].join('\n\n'))
    const split = bytes.indexOf(0xE8) + 1
    receipt.append(bytes.subarray(0, split))
    expect(await receipt.finish('responses')).toBeUndefined()
    receipt.append(bytes.subarray(split))
    expect(await receipt.finish('responses')).toBe('茶')
  })

  it('checks the destination, model, last input and previous state', () => {
    expect(route({}, 'https://example.com/v1/chat/completions', 'https://example.com/v2/')).toBeUndefined()
    expect(route({}, 'https://example.com/v1/chat/completions', 'https://other.example.com/v1/')).toBeUndefined()
    expect(route({ model: 'changed' })).toBeUndefined()
    expect(route({}, 'https://example.com/v1/chat/completions?key=private')).toBeUndefined()
    expect(route({}, 'https://user@example.com/v1/chat/completions')).toBeUndefined()
    expect(route({ model: '' })).toBeUndefined()
    expect(route({ messages: [] })).toBeUndefined()
    expect(route({ previous_response_id: 'prior' })?.disclose).toBe(false)
    expect(route({ input: messages }, 'https://api.openai.com/v1/responses')?.route.protocol).toBe('responses')
  })

  it('requires a complete tool event before accepting a continuation', async () => {
    const receipt = new ProviderCompletion()
    const encoder = new TextEncoder()
    const frames = [
      { delta: { content: 'Checking', tool_calls: [{ id: 'a', index: 0, function: { name: 'look' } }] } },
      { delta: { tool_calls: [{ index: 0, function: { name: 'up' } }] } },
      { delta: {}, finish_reason: 'tool_calls' },
    ]
    for (const frame of frames)
      receipt.append(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, ...frame }] })}\n\n`))
    expect(await receipt.finish('chat', true)).toBeUndefined()
    expect(receipt.pending).toBeUndefined()
    receipt.append(encoder.encode('data: [DONE]\n\n'))
    expect(await receipt.finish('chat')).toBeUndefined()
    expect(receipt.pending).toEqual([{ id: 'a', name: 'lookup' }])
  })

  it('keeps function calls separate from final Gemini and Responses replies', async () => {
    const encoder = new TextEncoder()
    const google = new ProviderCompletion()
    google.append(encoder.encode(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Checking' }, { functionCall: { name: 'lookup' } }] }, finishReason: 'STOP' }] })))
    expect(await google.finish('gemini')).toBeUndefined()
    expect(google.pending).toMatchObject([{ name: 'lookup' }])
    const responses = new ProviderCompletion()
    responses.append(encoder.encode(JSON.stringify({ status: 'completed', output: [{ type: 'function_call', call_id: 'a', name: 'lookup' }] })))
    expect(await responses.finish('responses')).toBeUndefined()
    expect(responses.pending).toEqual([{ id: 'a', name: 'lookup' }])
  })

  it('accepts a reader cancellation only after the final event', async () => {
    const receipt = new ProviderCompletion()
    const encoder = new TextEncoder()
    receipt.append(encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DO'))
    expect(await receipt.finish('chat', true)).toBeUndefined()
    receipt.append(encoder.encode('NE]\n\n'))
    expect(await receipt.finish('chat', true)).toBe('OK')
  })

  it('requires a complete response from the provider', async () => {
    const completion = new ProviderCompletion()
    const frame = (finish: string | null) => new TextEncoder().encode(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: finish }],
    })}\n\n`)
    completion.append(frame(null))
    expect(await completion.finish('chat')).toBeUndefined()
    completion.append(frame('stop'))
    expect(await completion.finish('chat', true)).toBeUndefined()
    expect(await completion.finish('chat')).toBe('OKOK')
    completion.append(frame('stop'))
    expect(await completion.finish('chat')).toBeUndefined()
  })
})
