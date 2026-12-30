import type { TextEvent } from '@xsai/text'

import type { ChatProvider } from '../../../types'

import { describe, expect, it } from 'vitest'

import { providerGoogleGenerativeAI } from './index'

async function createChatProvider() {
  return await providerGoogleGenerativeAI.createProvider({ apiKey: 'test-key' }) as ChatProvider
}

describe('google Generative AI provider', () => {
  // https://github.com/moeru-ai/airi/issues/3178
  // ROOT CAUSE:
  //
  // Disabling reasoning sent `none` for every model.
  // Gemini 2.5 Pro and Gemini 3 Flash reject that value.
  //
  // The fix sends `minimal` for those models.
  it('uses minimal effort for Issue #3178 when disabling reasoning for Gemini 2.5 Pro and Gemini 3 Flash', async () => {
    const provider = await createChatProvider()

    expect(provider.chat('gemini-2.5-pro', { reasoning: 'disabled' })).toMatchObject({ config: { reasoningEffort: 'minimal' } })
    expect(provider.chat('gemini-3-flash-preview', { reasoning: 'disabled' })).toMatchObject({ config: { reasoningEffort: 'minimal' } })
  })

  // https://github.com/moeru-ai/airi/pull/3202#discussion_r4403569638
  // ROOT CAUSE:
  //
  // The Gemini 3 match sent `minimal` for both Flash and Pro.
  // The provider now sends `low` for Pro because it is the lowest supported effort.
  it.each(['gemini-3-pro-preview', 'gemini-3.1-pro-preview'])('uses low effort for %s when reasoning is disabled', async (model) => {
    const provider = await createChatProvider()

    expect(provider.chat(model, { reasoning: 'disabled' })).toMatchObject({ config: { reasoningEffort: 'low' } })
  })

  it('preserves supported reasoning controls and server defaults', async () => {
    const provider = await createChatProvider()

    expect(provider.chat('gemini-2.5-flash', { reasoning: 'disabled' })).toMatchObject({ config: { reasoningEffort: 'none' } })
    expect(provider.chat('gemini-3-flash-preview', { reasoning: 'enabled' })).toMatchObject({ config: { reasoningEffort: 'medium' } })
    expect(provider.chat('gemini-2.5-flash').config).not.toHaveProperty('reasoningEffort')
  })
})

it('uses native streaming for the configured Gemini protocol and preserves local declarations', async () => {
  const provider = await providerGoogleGenerativeAI.createProvider({ apiKey: 'test-key', api: 'gemini' }) as ChatProvider
  const request = provider.chat('gemini-example')
  expect(request.protocol).toBe('gemini')
  const calls: Request[] = []
  const model = request.withFetch!(async (req) => {
    calls.push(req)
    const candidates = [{ content: { parts: [{ text: 'private', thought: true }, { text: 'Hello' }] }, finishReason: 'STOP' }]
    return new Response(`data: ${JSON.stringify({ candidates })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const stream = await model({
    input: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Hi' }],
    outputFormat: { type: 'object' },
    tools: [{ name: 'local', inputSchema: { schema: { type: 'object' } } }],
  })
  const events = []
  for await (const event of stream)
    events.push(event)
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-example:streamGenerateContent?alt=sse')
  expect(calls[0].headers.get('x-goog-api-key')).toBe('test-key')
  expect(await calls[0].json()).toMatchObject({
    generationConfig: { responseMimeType: 'application/json', responseJsonSchema: { type: 'object' } },
    systemInstruction: { parts: [{ text: 'Rules' }] },
    contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
    tools: [{ functionDeclarations: [{ name: 'local' }] }],
  })
  expect(events.filter(event => event.type === 'text.delta')).toEqual([expect.objectContaining({ delta: 'Hello' })])
  expect(events.at(-1)).toMatchObject({ type: 'step.end', status: 'completed', reason: 'stop' })
})

it('keeps Google Chat Completions as the default', async () => {
  const provider = await createChatProvider()
  const request = provider.chat('gemini-example')
  expect(request.protocol).toBe('chat-completions')
  const model = request.withFetch!(async (req) => {
    expect(req.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect(await req.json()).toMatchObject({ messages: [{ role: 'user', content: 'Hi' }] })
    return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  })
  await (await model({ input: 'Hi' })).cancel()
})

async function nativeStream(candidates: unknown[], requests: Request[]) {
  const provider = await providerGoogleGenerativeAI.createProvider({ apiKey: 'test-key', api: 'gemini' }) as ChatProvider
  return provider.chat('gemini-example').withFetch!(async (request) => {
    requests.push(request)
    return new Response(`data: ${JSON.stringify({ candidates })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  })
}

async function collect(stream: ReadableStream<TextEvent>) {
  const events = []
  for await (const event of stream)
    events.push(event)
  return events
}

it('keeps the signature and call ID on the native tool continuation', async () => {
  const part = { functionCall: { name: 'local', id: 'call', args: {} }, thoughtSignature: 'abc' }
  const requests: Request[] = []
  const model = await nativeStream([{ content: { parts: [part] }, finishReason: 'STOP' }], requests)
  const last = (await collect(await model({ input: 'start' }))).at(-1)
  if (last?.type !== 'step.end' || last.reason !== 'tool-calls')
    throw new Error('Expected a tool request')
  await collect(await model({ input: [
    last.message,
    { role: 'user', content: [{ type: 'tool-result', callId: 'call', output: 'ok' }] },
  ] }))
  expect(await requests[1].json()).toMatchObject({
    contents: [
      { role: 'model', parts: [part] },
      { role: 'user', parts: [{ functionResponse: { name: 'local', id: 'call', response: { output: 'ok' } } }] },
    ],
  })
})

it('does not complete a truncated stream or retry a failed native request', async () => {
  const model = await nativeStream([{ content: { parts: [{ text: 'partial' }] } }], [])
  await expect(collect(await model({ input: 'start' }))).rejects.toThrow('finish reason')
  const provider = await providerGoogleGenerativeAI.createProvider({ apiKey: 'test-key', api: 'gemini' }) as ChatProvider
  let count = 0
  const failed = provider.chat('gemini-example').withFetch!(async () => {
    count++
    return new Response('{}', { status: 503 })
  })
  await expect(Promise.resolve(failed({ input: 'start' }))).rejects.toThrow()
  expect(count).toBe(1)
})
