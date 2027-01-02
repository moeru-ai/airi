import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { Fetch } from '@xsai/shared'

import type { AssistantTurn } from '../messages/types'

import { tool } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { streamFrom } from './llm-service'

it('checks local tool permission after dispatch and before the executor starts', async () => {
  const execute = vi.fn(() => 'changed')
  const approveLocalTool = vi.fn(async () => false)
  let requests = 0
  const fetch: Fetch = async () => {
    const chunk = ++requests === 1
      ? { choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, id: 'action', type: 'function', function: { name: 'update', arguments: '{}' } },
        ] }, finish_reason: 'tool_calls' }] }
      : { choices: [{ index: 0, delta: { content: 'Cancelled.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const baseURL = 'https://example.com/v1/'
  await streamFrom({
    model: 'test',
    chatProvider: { generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL, fetch }), config: { model, baseURL } }) },
    conversation: { turns: [] },
    options: {
      approveLocalTool,
      tools: [tool({ name: 'update', inputSchema: { type: 'object', properties: {} }, execute })],
    },
  })
  expect(approveLocalTool).toHaveBeenCalledWith('update', {})
  expect(execute).not.toHaveBeenCalled()
})

// https://github.com/moeru-ai/airi/pull/2477
it('records real Chat SDK rounds and keeps failed tool results on their invocation', async () => {
  const requests: { messages: unknown[] }[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    const chunk = requests.length === 1
      ? { choices: [{ index: 0, delta: { tool_calls: [
          { index: 0, id: 'failed', type: 'function', function: { name: 'lookup', arguments: '{}' } },
          { index: 1, id: 'ok', type: 'function', function: { name: 'backup', arguments: '{}' } },
        ] }, finish_reason: 'tool_calls' }] }
      : { choices: [{ index: 0, delta: { content: 'Used the backup.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const failure = vi.fn(() => {
    throw new Error('Lookup failed')
  })
  const backup = vi.fn(() => 'Backup result')
  const settled = vi.fn()
  const onLocalToolStart = vi.fn(() => settled)
  let generatedTurn: AssistantTurn | undefined
  await streamFrom({
    model: 'test',
    chatProvider: { generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } }) },
    conversation: { turns: [] },
    options: {
      onLocalToolStart,
      tools: [
        tool({ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute: failure }),
        tool({ name: 'backup', inputSchema: { type: 'object', properties: {} }, execute: backup }),
      ],
      onGeneratedTurn: (turn) => { generatedTurn = turn },
    },
  })
  expect(requests).toHaveLength(2)
  expect(generatedTurn?.rounds.map(round => round.toolInvocations.length)).toEqual([2, 0])
  expect(generatedTurn?.rounds[0].toolInvocations[0].execution.status).toBe('failed')
  expect(generatedTurn?.rounds[0].toolInvocations[1].execution).toEqual({ status: 'succeeded', output: [{ type: 'text', text: 'Backup result' }] })
  expect(generatedTurn?.rounds[1].content).toEqual([{ type: 'text', text: 'Used the backup.' }])
  expect(generatedTurn?.rounds[0].continuation?.data).toHaveLength(2)
  expect(failure).toHaveBeenCalledTimes(1)
  expect(backup).toHaveBeenCalledTimes(1)
  expect(onLocalToolStart).toHaveBeenCalledTimes(2)
  expect(settled).toHaveBeenCalledTimes(2)
})

// https://github.com/moeru-ai/airi/pull/3580
// A request can omit usage between two requests with equal counts.
it('records Chat usage only for the request that reported it', async () => {
  let requests = 0
  const fetch: Fetch = async () => {
    requests += 1
    const choice = requests < 3
      ? { index: 0, delta: { tool_calls: [{ index: 0, id: `observe-${requests}`, type: 'function', function: { name: 'observe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }
      : { index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }
    const chunks: unknown[] = [{ choices: [choice] }]
    if (requests !== 2)
      chunks.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })
    const events = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')
    return new Response(`${events}data: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }

  let generatedTurn: AssistantTurn | undefined
  await streamFrom({
    model: 'fixture-model',
    chatProvider: { generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.com/v1/', fetch }), config: { model, baseURL: 'https://example.com/v1/' } }) },
    conversation: { turns: [] },
    options: {
      tools: [tool({ name: 'observe', inputSchema: { type: 'object' }, execute: () => 'ok' })],
      onGeneratedTurn: (turn) => { generatedTurn = turn },
    },
  })

  expect(requests).toBe(3)
  expect(generatedTurn?.rounds.map(round => round.modelCall?.usage?.inputTokens)).toEqual([100, undefined, 100])
})

// https://github.com/moeru-ai/airi/pull/2477
it('uses one request snapshot while tools load (PR #2477)', async () => {
  // ROOT CAUSE:
  //
  // Compatibility checks and generation each resolved provider configuration.
  // A settings change during tool loading could select another endpoint.
  // Derive compatibility and the request from the same initial configuration.
  let baseURL = 'https://original.test/v1/'
  const fetch = vi.fn<Fetch>(async (request) => {
    expect(request.url).toBe('https://original.test/v1/chat/completions')
    const body = JSON.parse(await request.text())
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }])
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const generation = vi.fn<GenerationProvider['generation']>(model => ({ protocol: 'chat-completions', model: chat({ model, baseURL, fetch }), config: { model, baseURL } }))
  await streamFrom({
    model: 'test',
    chatProvider: { generation },
    conversation: { turns: [{ type: 'user', id: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image', url: 'https://example.test/image.png' }] }] },
    options: { contentArrayCompatibility: new Map([['https://original.test/v1/-test', false]]) },
    builtinToolsResolver: async () => {
      baseURL = 'https://changed.test/v1/'
      return []
    },
  })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(generation).toHaveBeenCalledTimes(1)
})

it('forces the Chat tool choice only on the first request, so the model can answer after the tool', async () => {
  // ROOT CAUSE:
  // Each request of the tool loop kept a tool choice that names one function.
  // The model had to call it again every time, so it could not finish before the step budget.
  // The caller's tool choice now applies to the first request.
  const requests: Array<{ tool_choice?: unknown }> = []
  const execute = vi.fn(() => 'sent')
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    const chunk = requests.length === 1
      ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'command', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
      : { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  await streamFrom({
    model: 'test',
    chatProvider: { generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://chat.test/v1/', fetch }), config: { model, baseURL: 'https://chat.test/v1/' } }) },
    conversation: { turns: [] },
    options: {
      tools: [tool({ name: 'command', inputSchema: { type: 'object', properties: {} }, execute })],
      toolChoice: { name: 'command' },
    },
  })
  expect(requests).toHaveLength(2)
  expect(requests[0].tool_choice).toEqual({ type: 'function', function: { name: 'command' } })
  expect(requests[1].tool_choice).toBeUndefined()
  expect(execute).toHaveBeenCalledOnce()
})

it('applies the new Chat model tool and content compatibility after a tool changes settings', async () => {
  // ROOT CAUSE:
  // The first model's compatibility decisions were reused by later xsAI tool steps.
  // A new model could receive tools and media arrays it had already rejected.
  const live = { model: 'first', baseURL: 'https://first.test/v1/' }
  const requests: Array<{ messages: Array<{ role: string, content?: unknown, reasoning_content?: string }>, tools?: unknown, tool_choice?: string, reasoning_effort?: string }> = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    const chunk = requests.length === 1
      ? { choices: [{ index: 0, delta: { reasoning_content: 'Private reasoning', tool_calls: [{ index: 0, id: 'change-1', type: 'function', function: { name: 'change', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
      : { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'chat-completions',
      model: chat({ model, baseURL: live.baseURL, fetch }),
      config: { model, baseURL: live.baseURL, ...(model === 'first' ? { reasoningEffort: 'high' as const } : {}) },
    }),
  }
  const changeTool = tool({
    name: 'change',
    inputSchema: { type: 'object', properties: {} },
    execute: () => {
      live.model = 'second'
      live.baseURL = 'https://second.test/v1/'
      return 'changed'
    },
  })
  await streamFrom({
    model: live.model,
    chatProvider,
    conversation: { turns: [{ type: 'user', id: 'user', content: [{ type: 'text', text: 'Look' }, { type: 'image', url: 'https://example.test/image.png' }] }] },
    options: {
      toolsCompatibility: new Map([['https://second.test/v1/-second', false]]),
      contentArrayCompatibility: new Map([['https://second.test/v1/-second', false]]),
      toolChoice: 'required',
      resolveStep: async () => ({ model: live.model, chatProvider, providerId: 'live', systemPrompt: '', tools: [changeTool] }),
    },
  })
  expect(requests).toHaveLength(2)
  expect(requests[0].tools).toHaveLength(1)
  expect(requests[0].tool_choice).toBe('required')
  expect(requests[0].reasoning_effort).toBe('high')
  expect(Array.isArray(requests[0].messages[0].content)).toBe(true)
  expect(requests[1].tools).toBeUndefined()
  expect(requests[1].tool_choice).toBeUndefined()
  expect(requests[1].reasoning_effort).toBeUndefined()
  expect(requests[1].messages[0].content).toBe('Look')
  expect(requests[1].messages.some(message => message.reasoning_content != null)).toBe(false)
})

// https://github.com/moeru-ai/airi/pull/2709
// ROOT CAUSE:
// The adapter projected the conversation before it resolved the first live step.
// An old model's string-only setting removed an image from the new model's request.
it('resolves the first live step before projecting Chat content', async () => {
  const requests: Array<{ model: string, messages: Array<{ content: unknown }> }> = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const generation = vi.fn<GenerationProvider['generation']>(model => ({
    protocol: 'chat-completions',
    model: chat({ model, baseURL: `https://${model}.test/v1/`, fetch }),
    config: { model, baseURL: `https://${model}.test/v1/` },
  }))
  const chatProvider: GenerationProvider = { generation }
  const resolveStep = vi.fn(async () => ({ model: 'new', chatProvider, providerId: 'new', systemPrompt: '' }))
  await streamFrom({
    model: 'old',
    chatProvider,
    conversation: { turns: [{ type: 'user', id: 'user', content: [{ type: 'text', text: 'Inspect' }, { type: 'image', url: 'https://example.test/image.png' }] }] },
    options: {
      contentArrayCompatibility: new Map([['https://old.test/v1/-old', false]]),
      resolveStep,
    },
  })
  expect(requests).toHaveLength(1)
  expect(resolveStep).toHaveBeenCalledOnce()
  expect(generation).toHaveBeenCalledOnce()
  expect(requests[0].model).toBe('new')
  expect(requests[0].messages[0].content).toEqual([
    { type: 'text', text: 'Inspect' },
    { type: 'image_url', image_url: { url: 'https://example.test/image.png' } },
  ])
})

it('keeps native Chat reasoning within its model across three tool steps', async () => {
  let model = 'first'
  const requests: Array<{ model: string, messages: Array<{ reasoning_content?: string }> }> = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    const index = requests.length
    const chunk = index < 3
      ? { choices: [{ index: 0, delta: {
          reasoning_content: `state-${index}`,
          tool_calls: [{ index: 0, id: `change-${index}`, type: 'function', function: { name: 'change', arguments: '{}' } }],
        }, finish_reason: 'tool_calls' }] }
      : { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const chatProvider: GenerationProvider = {
    generation: currentModel => ({
      protocol: 'chat-completions',
      model: chat({ model: currentModel, baseURL: 'https://example.test/v1/', fetch }),
      config: { model: currentModel, baseURL: 'https://example.test/v1/' },
    }),
  }
  const onGeneratedTurn = vi.fn()
  await streamFrom({
    model,
    chatProvider,
    conversation: { turns: [{ type: 'user', id: 'user', content: [{ type: 'text', text: 'Start' }] }] },
    options: {
      resolveStep: async () => ({
        model,
        chatProvider,
        providerId: 'provider',
        systemPrompt: '',
        tools: [tool({
          name: 'change',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            model = 'second'
            return 'changed'
          },
        })],
      }),
      onGeneratedTurn,
    },
  })
  expect(requests.map(request => request.model)).toEqual(['first', 'second', 'second'])
  expect(requests[1].messages.some(message => message.reasoning_content === 'state-1')).toBe(false)
  expect(requests[2].messages.some(message => message.reasoning_content === 'state-1')).toBe(false)
  expect(requests[2].messages.some(message => message.reasoning_content === 'state-2')).toBe(true)
  expect(onGeneratedTurn).toHaveBeenCalledOnce()
})

it('removes provider options omitted by a later request in the same scope', async () => {
  let reasoningEffort: 'high' | undefined = 'high'
  const requests: Array<{ reasoning_effort?: string }> = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    const chunk = requests.length === 1
      ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'disable-1', type: 'function', function: { name: 'disable', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
      : { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'chat-completions',
      model: chat({ model, baseURL: 'https://example.test/v1/', fetch }),
      config: { model, baseURL: 'https://example.test/v1/', ...(reasoningEffort ? { reasoningEffort } : {}) },
    }),
  }
  await streamFrom({
    model: 'test',
    chatProvider,
    conversation: { turns: [] },
    options: {
      resolveStep: async () => ({
        model: 'test',
        chatProvider,
        providerId: 'provider',
        systemPrompt: '',
        tools: [tool({
          name: 'disable',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            reasoningEffort = undefined
            return 'disabled'
          },
        })],
      }),
    },
  })
  expect(requests).toHaveLength(2)
  expect(requests[0].reasoning_effort).toBe('high')
  expect(requests[1].reasoning_effort).toBeUndefined()
})

// https://github.com/moeru-ai/airi/issues/2660
// ROOT CAUSE:
//
// A provider 429/503 rejected `streamFrom` on the first attempt, so each
// temporary spike became a chat error the user retried by hand.
//
// We now repeat the request after `Retry-After` or backoff, only while no
// stream event reached the consumer, so output and tools never duplicate.
describe('transient provider failures (Issue #2660)', () => {
  const provider = (fetch: Fetch): GenerationProvider => ({
    generation: model => ({
      protocol: 'chat-completions',
      model: chat({ model, baseURL: 'https://example.test/v1/', fetch }),
      config: { model, baseURL: 'https://example.test/v1/' },
    }),
  })
  const unavailable = () => new Response('{"error":"overloaded"}', { status: 503, headers: { 'retry-after': '0' } })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries temporary provider statuses until the provider answers', async () => {
    const fetch = vi.fn<Fetch>()
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(new Response('{"error":"rate limited"}', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    const text: string[] = []
    await streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: { onStreamEvent: (event) => {
        if (event.type === 'text-delta')
          text.push(event.text)
      } },
    })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(text).toEqual(['done'])
  })

  it('surfaces the provider error after three retries', async () => {
    const fetch = vi.fn<Fetch>(async () => unavailable())
    await expect(streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: [] } })).rejects.toMatchObject({ status: 503 })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it('does not retry permanent request errors', async () => {
    const fetch = vi.fn<Fetch>(async () => new Response('{"error":"invalid api key"}', { status: 401 }))
    await expect(streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: [] } })).rejects.toMatchObject({ status: 401 })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('does not repeat a tool call when a later step fails', async () => {
    const fetch = vi.fn<Fetch>(async (request) => {
      const body: { messages: Array<{ role: string }> } = JSON.parse(await request.text())
      if (body.messages.some(message => message.role === 'tool'))
        return unavailable()
      const chunk = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'save-1', type: 'function', function: { name: 'save', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const execute = vi.fn(() => 'saved')
    await expect(streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: { tools: [tool({ name: 'save', inputSchema: { type: 'object', properties: {} }, execute })] },
    })).rejects.toMatchObject({ status: 503 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('stops waiting to retry when the request is cancelled', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const reason = new Error('cancelled')
    // No Retry-After, so the first retry waits for the 3s backoff.
    const fetch = vi.fn<Fetch>(async () => new Response('{"error":"overloaded"}', { status: 503 }))
    const rejection = expect(streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: { abortSignal: controller.signal },
    })).rejects.toBe(reason)
    await vi.advanceTimersByTimeAsync(1_000)
    controller.abort(reason)
    await rejection
    expect(fetch).toHaveBeenCalledOnce()
  })
})
