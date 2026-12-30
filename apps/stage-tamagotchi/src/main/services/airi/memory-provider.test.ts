import { describe, expect, it } from 'vitest'

import { ProviderCompletion, providerRoute } from './memory-provider'

const endpoint = 'http://127.0.0.1:39472/v1/chat/completions'
const text = 'What drink do I like?'
const messages = [{ role: 'user', content: text }]

function route(extra: Record<string, unknown>, url = endpoint) {
  const body = JSON.stringify({ stream: true, model: 'example', messages, ...extra })
  return providerRoute({ endpoint: url, body, text, user: 'turn', generation: 'lease', headers: {} })
}

describe('direct provider exchange', () => {
  it('offers a text-only candidate for ordinary desktop tools', () => {
    const tools = [{ type: 'function', function: { name: 'builtIn_drawCard' } }]
    const target = route({ tools })
    expect(target?.disclose).toBe(true)
    expect(JSON.parse(target!.candidate)).not.toHaveProperty('tools')
    expect(route({ tools, tool_choice: 'required' })?.disclose).toBe(false)
    expect(route({ tools: [{ type: 'function', function: { name: 'get_weather' } }] })?.disclose).toBe(true)
    expect(route({ tools: [{ type: 'web_search' }] })?.disclose).toBe(false)
  })

  it('removes Responses functions and refuses provider-managed tools', () => {
    const url = 'https://api.openai.com/v1/responses'
    const input = [{ role: 'user', content: [{ type: 'input_text', text }] }]
    const tools = [{ type: 'function', name: 'get_weather' }]
    const target = route({ input, tools }, url)
    expect(target?.route.protocol).toBe('responses')
    expect(target?.disclose).toBe(true)
    expect(JSON.parse(target!.candidate)).not.toHaveProperty('tools')
    expect(route({ input, tools: [{ type: 'web_search' }] }, url)?.disclose).toBe(false)
    expect(route({ input, previous_response_id: 'previous' }, url)?.disclose).toBe(false)
  })

  it('validates completed Responses output across UTF-8 chunks', () => {
    const receipt = new ProviderCompletion()
    const bytes = new TextEncoder().encode([
      'data: {"type":"response.output_text.delta","delta":"茶"}',
      'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message"}]}}',
    ].join('\n\n'))
    const split = bytes.indexOf(0xE8) + 1
    receipt.append(bytes.subarray(0, split))
    expect(receipt.finish('responses')).toBeUndefined()
    receipt.append(bytes.subarray(split))
    expect(receipt.finish('responses')).toBe('茶')
  })

  it('checks the destination, model, last input and previous state', () => {
    expect(route({}, 'https://example.com/v1/chat/completions')).toBeUndefined()
    expect(route({ model: '' })).toBeUndefined()
    expect(route({ messages: [] })).toBeUndefined()
    expect(route({ previous_response_id: 'prior' })?.disclose).toBe(false)
    expect(route({ input: messages }, 'https://api.openai.com/v1/responses')?.route.protocol).toBe('responses')
  })

  it('accepts a reader cancellation only after the final event', () => {
    const receipt = new ProviderCompletion()
    const encoder = new TextEncoder()
    receipt.append(encoder.encode('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DO'))
    expect(receipt.finish('chat', true)).toBeUndefined()
    receipt.append(encoder.encode('NE]\n\n'))
    expect(receipt.finish('chat', true)).toBe('OK')
  })

  it('requires a complete response from the provider', () => {
    const completion = new ProviderCompletion()
    const frame = (finish: string | null) => new TextEncoder().encode(`data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: finish }],
    })}\n\n`)
    completion.append(frame(null))
    expect(completion.finish('chat')).toBeUndefined()
    completion.append(frame('stop'))
    expect(completion.finish('chat', true)).toBeUndefined()
    expect(completion.finish('chat')).toBe('OKOK')
    completion.append(frame('stop'))
    expect(completion.finish('chat')).toBeUndefined()
  })
})
