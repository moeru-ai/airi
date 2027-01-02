import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { Fetch } from '@xsai/shared'
import type { Tool } from '@xsai/text'

import type { AssistantTurn, Conversation } from '../messages/types'

import { getDefinedProvider } from '@proj-airi/provider-inference'
import { tool } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { responses } from '@xsai/text-responses'
import { describe, expect, it, vi } from 'vitest'

import { createOpenAiInputTokenCounter } from '../messages/context-token-counters'
import { readTurns } from '../messages/turns'
import { streamFrom } from './llm-service'

type WireItem = Record<string, unknown>

function sse(events: unknown[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}

function completed(output: WireItem[]) {
  return [
    ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
    { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ]
}

function provider(fetch: Fetch, baseURL = 'https://example.test/v1/'): GenerationProvider {
  return {
    generation: model => ({
      protocol: 'responses',
      webSearch: false,
      model: responses({ model, baseURL, fetch }),
      config: { model, baseURL },
    }),
  }
}

// https://github.com/moeru-ai/airi/pull/3580
// The count must use the tool choice and reasoning options sent to generation.
it('uses the same Responses request fields for counting and generation', async () => {
  const requests: Record<string, unknown>[] = []
  const counterFetch: (url: URL, init: RequestInit) => Promise<Response> = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ input_tokens: 10 }))
  }
  const modelFetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed([]))
  }
  const config = { model: 'fixture-model', baseURL: 'https://example.com/v1/', reasoningEffort: 'low' as const }
  const counter = createOpenAiInputTokenCounter({ ...config, fetch: counterFetch })
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: false,
      model: responses({ model, baseURL: config.baseURL, fetch: modelFetch }),
      config: { ...config, model },
    }),
  }

  await streamFrom({
    model: config.model,
    chatProvider,
    conversation: { turns: [{ type: 'user', id: 'goal', content: [{ type: 'text', text: 'Read the state.' }] }] },
    options: {
      toolChoice: 'required',
      tools: [tool({ name: 'observe', inputSchema: { type: 'object' }, execute: () => 'ok' })],
      prepareConversation: async (conversation, target) => {
        await counter.countInputTokens(target.readProjectedRequest?.(conversation))
        return conversation
      },
    },
  })

  expect(requests).toHaveLength(2)
  const [counted, generation] = requests
  expect(counted).toEqual({
    model: generation.model,
    input: generation.input,
    tools: generation.tools,
    reasoning: { effort: 'low' },
    tool_choice: 'required',
  })
  expect(generation).toMatchObject({ reasoning: counted.reasoning, tool_choice: counted.tool_choice })
})

// https://github.com/moeru-ai/airi/pull/3580
// A request can omit usage between two requests with equal counts.
it('records Responses usage only for the request that reported it', async () => {
  let requests = 0
  const fetch: Fetch = async () => {
    requests += 1
    const output: WireItem[] = requests < 3
      ? [{ type: 'function_call', id: `fc-${requests}`, call_id: `observe-${requests}`, name: 'observe', arguments: '{}' }]
      : []
    const usage = requests === 2 ? undefined : { input_tokens: 100, output_tokens: 5, total_tokens: 105 }
    return sse([
      ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { status: 'completed', output, usage } },
    ])
  }

  let generatedTurn: AssistantTurn | undefined
  await streamFrom({
    model: 'fixture-model',
    chatProvider: provider(fetch),
    conversation: { turns: [] },
    options: {
      tools: [tool({ name: 'observe', inputSchema: { type: 'object' }, execute: () => 'ok' })],
      onGeneratedTurn: (turn) => { generatedTurn = turn },
    },
  })

  expect(requests).toBe(3)
  expect(generatedTurn?.rounds.map(round => round.modelCall?.usage?.inputTokens)).toEqual([100, undefined, 100])
})

it('refreshes Responses settings after a tool changes the character configuration', async () => {
  const live = { model: 'first-model', prompt: 'First prompt', baseURL: 'https://first.example/v1/', toolName: 'rename' }
  const reasoning: WireItem = { type: 'reasoning', id: 'private-1', summary: [], encrypted_content: 'first-provider-state' }
  const requests: Array<{ url: string, body: { model?: string, input?: WireItem[], tools?: Array<{ name?: string }> } }> = []
  const fetch: Fetch = async (request) => {
    requests.push({ url: request.url, body: JSON.parse(await request.text()) })
    return sse(completed(requests.length === 1
      ? [reasoning, { type: 'function_call', id: 'fc-1', call_id: 'rename-1', name: 'rename', arguments: '{}' }]
      : []))
  }
  const liveProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: false,
      model: responses({ model, baseURL: live.baseURL, fetch }),
      config: { model, baseURL: live.baseURL },
    }),
  }
  const changeSettings = () => {
    live.model = 'second-model'
    live.prompt = 'Edited prompt'
    live.baseURL = 'https://second.example/v1/'
    live.toolName = 'new_tool'
    return 'done'
  }

  await streamFrom({
    model: live.model,
    chatProvider: liveProvider,
    conversation: { turns: [] },
    options: {
      resolveStep: async () => ({
        model: live.model,
        chatProvider: liveProvider,
        providerId: 'live',
        systemPrompt: live.prompt,
        tools: [tool({
          name: live.toolName,
          inputSchema: { type: 'object', properties: {} },
          execute: changeSettings,
        })],
      }),
    },
  })

  expect(requests).toHaveLength(2)
  expect(requests[0].url).toContain('first.example')
  expect(requests[0].body.model).toBe('first-model')
  expect(requests[0].body.input?.find(item => item.type === 'message' && item.role === 'system')?.content).toBe('First prompt')
  expect(requests[1].url).toContain('second.example')
  expect(requests[1].body.model).toBe('second-model')
  expect(requests[1].body.input?.find(item => item.type === 'message' && item.role === 'system')?.content).toBe('Edited prompt')
  expect(requests[1].body.input?.some(item => item.type === 'reasoning')).toBe(false)
  expect(requests[1].body.tools?.[0]?.name).toBe('new_tool')
})

it('removes local and hosted tools for a newly incompatible Responses model', async () => {
  const live = { model: 'first', baseURL: 'https://first.test/v1/' }
  const requests: Array<{ tools?: unknown, tool_choice?: string }> = []
  const localExecution: string[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed(requests.length === 1
      ? [{ type: 'function_call', id: 'fc-1', call_id: 'change-1', name: 'change', arguments: '{}' }]
      : []))
  }
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: true,
      model: responses({ model, baseURL: live.baseURL, fetch }),
      config: { model, baseURL: live.baseURL },
    }),
  }
  await streamFrom({
    model: live.model,
    chatProvider,
    conversation: { turns: [] },
    options: {
      toolsCompatibility: new Map([['responses:https://second.test/v1/-second', false]]),
      toolChoice: 'required',
      onLocalToolStart: () => {
        localExecution.push('start')
        return () => {
          localExecution.push('settled')
        }
      },
      resolveStep: async () => ({
        model: live.model,
        chatProvider,
        providerId: 'live',
        systemPrompt: '',
        tools: [tool({
          name: 'change',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            localExecution.push('execute')
            live.model = 'second'
            live.baseURL = 'https://second.test/v1/'
            return 'changed'
          },
        })],
      }),
    },
  })
  expect(requests).toHaveLength(2)
  expect(localExecution).toEqual(['start', 'execute', 'settled'])
  expect(requests[0].tools).toHaveLength(2)
  expect(requests[0].tool_choice).toBe('required')
  expect(requests[1].tools).toBeUndefined()
  expect(requests[1].tool_choice).toBeUndefined()
})

it('continues one assistant turn in Chat Completions after a Responses tool switches protocol', async () => {
  const live: { protocol: 'responses' | 'chat-completions', model: string } = { protocol: 'responses', model: 'responses-model' }
  const requests: Array<{ url: string, body: Record<string, unknown> }> = []
  const events: unknown[] = []
  const onGeneratedTurn = vi.fn()
  const fetch: Fetch = async (request) => {
    requests.push({ url: request.url, body: JSON.parse(await request.text()) })
    if (requests.length === 1)
      return sse(completed([{ type: 'function_call', id: 'fc-1', call_id: 'switch-1', name: 'switch_protocol', arguments: '{}' }]))
    return sse([{ choices: [{ index: 0, delta: { content: 'Continued.' }, finish_reason: 'stop' }] }])
  }
  const liveProvider: GenerationProvider = {
    generation: model => live.protocol === 'responses'
      ? { protocol: 'responses', webSearch: false, model: responses({ model, baseURL: 'https://responses.example/v1/', fetch }), config: { model, baseURL: 'https://responses.example/v1/' } }
      : { protocol: 'chat-completions', model: chat({ model, baseURL: 'https://chat.example/v1/', fetch }), config: { model, baseURL: 'https://chat.example/v1/' } },
  }

  await streamFrom({
    model: live.model,
    chatProvider: liveProvider,
    conversation: { turns: [] },
    options: {
      resolveStep: async () => ({
        model: live.model,
        chatProvider: liveProvider,
        providerId: 'live',
        systemPrompt: 'The character stays the same.',
        tools: [tool({
          name: 'switch_protocol',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            live.protocol = 'chat-completions'
            live.model = 'chat-model'
            return 'switched'
          },
        })],
      }),
      onGeneratedTurn,
      onStreamEvent: (event) => { events.push(event) },
    },
  })

  expect(requests).toHaveLength(2)
  expect(requests[0].url).toContain('responses.example')
  expect(requests[1].url).toContain('chat.example')
  expect(requests[1].body.model).toBe('chat-model')
  expect(JSON.stringify(requests[1].body.messages)).toContain('switched')
  expect(onGeneratedTurn).toHaveBeenCalledOnce()
  const rounds = onGeneratedTurn.mock.calls[0][0].rounds
  expect(rounds.map((round: { continuation?: { protocol: string } }) => round.continuation?.protocol))
    .toEqual(['responses', 'chat-completions'])
  expect(new Set(rounds.map((round: { id: string }) => round.id)).size).toBe(rounds.length)
  expect(new Set(rounds.flatMap((round: { toolInvocations: Array<{ id: string }> }) => round.toolInvocations.map(call => call.id))).size)
    .toBe(rounds.flatMap((round: { toolInvocations: unknown[] }) => round.toolInvocations).length)
  expect(rounds[0].toolInvocations[0].id).toBe(`${rounds[0].id}/switch-1`)
  expect(events.filter(event => (event as { type: string }).type === 'finish')).toHaveLength(1)
})

it('continues one assistant turn in Responses after a Chat Completions tool switches protocol', async () => {
  const live: { protocol: 'responses' | 'chat-completions', model: string } = { protocol: 'chat-completions', model: 'chat-model' }
  const requests: Array<{ url: string, body: Record<string, unknown> }> = []
  const onGeneratedTurn = vi.fn()
  const fetch: Fetch = async (request) => {
    requests.push({ url: request.url, body: JSON.parse(await request.text()) })
    if (requests.length === 1) {
      return sse([
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'switch-1', type: 'function', function: { name: 'switch_protocol', arguments: '{}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ])
    }
    return sse(completed([{ type: 'message', role: 'assistant', id: 'answer-1', content: [{ type: 'output_text', text: 'Continued.', annotations: [] }] }]))
  }
  const liveProvider: GenerationProvider = {
    generation: model => live.protocol === 'chat-completions'
      ? { protocol: 'chat-completions', model: chat({ model, baseURL: 'https://chat.example/v1/', fetch }), config: { model, baseURL: 'https://chat.example/v1/' } }
      : { protocol: 'responses', webSearch: false, model: responses({ model, baseURL: 'https://responses.example/v1/', fetch }), config: { model, baseURL: 'https://responses.example/v1/' } },
  }

  await streamFrom({
    model: live.model,
    chatProvider: liveProvider,
    conversation: { turns: [] },
    options: {
      resolveStep: async () => ({
        model: live.model,
        chatProvider: liveProvider,
        providerId: 'live',
        systemPrompt: 'The character stays the same.',
        tools: [tool({
          name: 'switch_protocol',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            live.protocol = 'responses'
            live.model = 'responses-model'
            return 'switched'
          },
        })],
      }),
      onGeneratedTurn,
    },
  })

  expect(requests).toHaveLength(2)
  expect(requests[0].url).toContain('chat.example')
  expect(requests[1].url).toContain('responses.example')
  expect(requests[1].body.model).toBe('responses-model')
  expect(JSON.stringify(requests[1].body.input)).toContain('switched')
  expect(onGeneratedTurn).toHaveBeenCalledOnce()
  const rounds: AssistantTurn['rounds'] = onGeneratedTurn.mock.calls[0][0].rounds
  expect(rounds.map(round => round.continuation?.protocol)).toEqual(['chat-completions', 'responses'])
  expect(new Set(rounds.map(round => round.id)).size).toBe(rounds.length)
  const invocationIds = rounds.flatMap(round => round.toolInvocations.map(call => call.id))
  expect(new Set(invocationIds).size).toBe(invocationIds.length)
  expect(rounds[0].toolInvocations[0].id).toBe(`${rounds[0].id}/switch-1`)
})

it('projects stored audio again for the model that a tool step selects', async () => {
  const live: { protocol: 'responses' | 'chat-completions', model: string } = { protocol: 'chat-completions', model: 'audio-model' }
  const requests: Array<{ url: string, body: Record<string, unknown> }> = []
  const fetch: Fetch = async (request) => {
    requests.push({ url: request.url, body: JSON.parse(await request.text()) })
    if (requests.length === 1) {
      return sse([
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'switch-1', type: 'function', function: { name: 'switch_model', arguments: '{}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ])
    }
    return sse(completed([{ type: 'message', role: 'assistant', id: 'answer-1', content: [{ type: 'output_text', text: 'Continued.', annotations: [] }] }]))
  }
  const liveProvider: GenerationProvider = {
    generation: model => live.protocol === 'chat-completions'
      ? { protocol: 'chat-completions', model: chat({ model, baseURL: 'https://chat.example/v1/', fetch }), config: { model, baseURL: 'https://chat.example/v1/' } }
      : { protocol: 'responses', webSearch: false, model: responses({ model, baseURL: 'https://responses.example/v1/', fetch }), config: { model, baseURL: 'https://responses.example/v1/' } },
  }
  const conversation: Conversation = {
    turns: [{ type: 'user', id: 'audio-question', content: [{ type: 'audio', data: 'AA==', format: 'wav' }] }],
  }
  const prepareConversation = vi.fn(async (source: Conversation, target: { model: string }) => {
    if (target.model === 'audio-model')
      return source
    const projected = structuredClone(source)
    for (const turn of projected.turns) {
      if (turn.type === 'user')
        turn.content = turn.content.map(part => part.type === 'audio' ? { type: 'text' as const, text: 'spoken words' } : part)
    }
    return projected
  })

  await streamFrom({
    model: live.model,
    chatProvider: liveProvider,
    conversation,
    options: {
      prepareConversation,
      resolveStep: async () => ({
        model: live.model,
        chatProvider: liveProvider,
        providerId: 'live',
        systemPrompt: '',
        tools: [tool({
          name: 'switch_model',
          inputSchema: { type: 'object', properties: {} },
          execute: () => {
            live.protocol = 'responses'
            live.model = 'text-model'
            return 'switched'
          },
        })],
      }),
    },
  })

  expect(prepareConversation).toHaveBeenCalledTimes(2)
  expect(prepareConversation.mock.calls.map(([, target]) => target.model)).toEqual(['audio-model', 'text-model'])
  expect(JSON.stringify(requests[0].body.messages)).toContain('input_audio')
  expect(JSON.stringify(requests[1].body.input)).toContain('spoken words')
  expect(JSON.stringify(requests[1].body.input)).not.toContain('input_audio')
  expect(conversation.turns[0]).toMatchObject({ content: [{ type: 'audio', data: 'AA==' }] })
})

// https://github.com/moeru-ai/airi/pull/2477#discussion_r4005498799
it.each(['explicit', 'compatibility'] as const)('disables hosted search under the %s tool policy (PR #2477)', async (policy) => {
  const fetch = vi.fn<Fetch>(async (request) => {
    expect(JSON.parse(await request.text())).not.toHaveProperty('tools')
    return sse(completed([]))
  })
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: true,
      model: responses({ model, baseURL: 'https://example.test/v1/', fetch }),
      config: { model, baseURL: 'https://example.test/v1/' },
    }),
  }
  await streamFrom({ model: 'test', chatProvider, conversation: { turns: [] }, options: policy === 'explicit'
    ? { supportsTools: false }
    : { toolsCompatibility: new Map([['responses:https://example.test/v1/-test', false]]) } })
  expect(fetch).toHaveBeenCalledTimes(1)
})

describe('responses generation', () => {
  it('executes functions and preserves ordered native Items and aggregate usage', async () => {
    const reasoning: WireItem = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' }
    const call: WireItem = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{}' }
    const answer: WireItem = { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'Sunny.', annotations: [] }] }
    const requests: unknown[] = []
    const fetch: Fetch = async (request) => {
      expect(request.url).toBe('https://example.test/v1/responses')
      requests.push(JSON.parse(await request.text()))
      return requests.length === 1
        ? sse([
            { type: 'response.output_item.added', output_index: 0, item: reasoning },
            { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Checking.' },
            ...completed([reasoning, call]),
          ])
        : sse([
            { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Sunny.' },
            ...completed([answer]),
          ])
    }
    const execute = vi.fn(() => 'sunny')
    const weatherTool: Tool = tool({ name: 'weather', inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false }, execute })
    const onGeneratedTurn = vi.fn()
    const onUsage = vi.fn()
    const onStreamEvent = vi.fn()
    await streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: readTurns([{ id: 'user', role: 'user', segments: [{ type: 'text', text: 'Weather?' }] }]) },
      options: { tools: [weatherTool], providerId: 'provider/test', onGeneratedTurn, onUsage, onStreamEvent },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({
      store: false,
      input: [
        { type: 'message', role: 'user', content: 'Weather?' },
        reasoning,
        call,
        { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
      ],
    })
    const generatedTurn: AssistantTurn = onGeneratedTurn.mock.calls[0][0]
    expect(generatedTurn.rounds).toHaveLength(2)
    expect(generatedTurn.rounds[0].continuation).toMatchObject({ protocol: 'responses', version: 2 })
    expect(generatedTurn.rounds[0].toolInvocations[0]).toMatchObject({ callId: 'call_1', execution: { status: 'succeeded', output: [{ type: 'text', text: 'sunny' }] } })
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 20, outputTokens: 10, totalTokens: 30, source: 'reported' })
    expect(onStreamEvent).toHaveBeenCalledWith({ type: 'reasoning-delta', text: 'Checking.' })
    expect(onStreamEvent).toHaveBeenLastCalledWith({ type: 'finish' })
  })

  it('maps image input and named function selection without chat wire fields', async () => {
    const fetch: Fetch = async (request) => {
      const body = JSON.parse(await request.text())
      expect(body.input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'low' }] }])
      expect(body.tool_choice).toEqual({ type: 'function', name: 'inspect' })
      expect(body.messages).toBeUndefined()
      return sse(completed([]))
    }
    await streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: readTurns([{ id: 'user', role: 'user', segments: [{ type: 'image', url: 'data:image/png;base64,AA==', detail: 'low' }] }]) },
      options: { toolChoice: { name: 'inspect' } },
    })
  })

  it('maps audio input to an input_audio part with data URL', async () => {
    const fetch: Fetch = async (request) => {
      const body = JSON.parse(await request.text())
      expect(body.input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_audio', audio_url: 'data:audio/wav;base64,UklGRg==' }] }])
      return sse(completed([]))
    }
    await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: readTurns([{ id: 'user', role: 'user', segments: [{ type: 'audio', data: 'UklGRg==', format: 'wav' }] }]) } })
  })

  it('does not persist a failed response', async () => {
    const onGeneratedTurn = vi.fn()
    await expect(streamFrom({
      model: 'test',
      chatProvider: provider(async () => sse([{ type: 'response.failed', response: { status: 'failed', output: [], error: { message: 'provider failed' } } }])),
      conversation: { turns: [] },
      options: { onGeneratedTurn },
    })).rejects.toThrow('provider failed')
    expect(onGeneratedTurn).not.toHaveBeenCalled()
  })

  it('cancels an active reader on abort', async () => {
    const abort = new AbortController()
    const cancelled = vi.fn()
    const fetch: Fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"hello"}\n\n'))
      },
      cancel: cancelled,
    }))
    await expect(streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        abortSignal: abort.signal,
        onStreamEvent: (event) => {
          if (event.type === 'text-delta')
            abort.abort(new Error('cancelled'))
        },
      },
    })).rejects.toThrow('cancelled')
    expect(cancelled).toHaveBeenCalledTimes(1)
  })
})

it('stores a checkpoint after an explicit decision-step budget', async () => {
  const toolSteps = 35
  let requestCount = 0
  const execute = vi.fn(() => 'done')
  const onGeneratedTurn = vi.fn()
  await streamFrom({
    model: 'test',
    chatProvider: provider(async () => {
      requestCount += 1
      if (requestCount > toolSteps)
        return sse(completed([{ type: 'message', role: 'assistant', id: 'answer-1', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }]))
      return sse(completed([{ type: 'function_call', id: `fc_${requestCount}`, call_id: `call_${requestCount}`, name: 'repeat', arguments: '{}' }]))
    }),
    conversation: { turns: [] },
    options: {
      maxSteps: 30,
      tools: [tool({ name: 'repeat', inputSchema: { type: 'object', properties: {} }, execute })],
      onGeneratedTurn,
    },
  })
  expect(requestCount).toBe(30)
  expect(execute).toHaveBeenCalledTimes(30)
  expect(onGeneratedTurn).toHaveBeenCalledTimes(1)
  expect(onGeneratedTurn.mock.calls[0][0].rounds).toHaveLength(30)
  expect(onGeneratedTurn.mock.calls[0][0].stopReason).toEqual({ type: 'step-limit', maxSteps: 30, completedSteps: 30 })
})

it('forces the tool choice only on the first request, so the model can answer after the tool', async () => {
  const bodies: Array<{ tool_choice?: unknown }> = []
  const execute = vi.fn(() => 'sent')
  await streamFrom({
    model: 'test',
    chatProvider: provider(async (request) => {
      bodies.push(JSON.parse(await request.text()))
      if (bodies.length === 1)
        return sse(completed([{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'command', arguments: '{}' }]))
      return sse(completed([{ type: 'message', role: 'assistant', id: 'answer-1', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }]))
    }),
    conversation: { turns: [] },
    options: {
      tools: [tool({ name: 'command', inputSchema: { type: 'object', properties: {} }, execute })],
      toolChoice: { name: 'command' },
    },
  })
  expect(bodies).toHaveLength(2)
  expect(bodies[0].tool_choice).toEqual({ type: 'function', name: 'command' })
  expect(bodies[1].tool_choice).toBeUndefined()
  expect(execute).toHaveBeenCalledOnce()
})

it('projects structured context and media directly without Chat compatibility loss', async () => {
  const context: Conversation = { turns: readTurns([{
    id: 'input',
    role: 'user',
    segments: [
      { type: 'text', text: 'Inspect these.' },
      { type: 'image', url: 'https://example.test/image.png' },
      { type: 'file', url: 'https://example.test/report.pdf', name: 'report.pdf' },
      { type: 'domain-event', eventType: 'sensor', payload: { temperature: 21 } },
    ],
  }]) }
  const snapshot = structuredClone(context)
  const fetch = vi.fn<Fetch>(async (request) => {
    const body = JSON.parse(await request.text())
    expect(body.input[0].content).toEqual([
      { type: 'input_text', text: 'Inspect these.' },
      { type: 'input_image', image_url: 'https://example.test/image.png' },
      { type: 'input_file', file_url: 'https://example.test/report.pdf', filename: 'report.pdf' },
      { type: 'input_text', text: 'Domain event: sensor\n{\n  "temperature": 21\n}' },
    ])
    expect(body.messages).toBeUndefined()
    return sse(completed([]))
  })
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: context, options: { supportsContentArray: false } })
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(context).toEqual(snapshot)
})

it('uses one context for Chat and Responses while keeping call and result order', async () => {
  const context: Conversation = { turns: readTurns([
    { id: 'event', role: 'event', segments: [{ type: 'domain-event', eventType: 'clock', payload: { hour: 12 } }] },
    { id: 'call', role: 'assistant', segments: [{ type: 'tool-call', callId: 'call-1', name: 'read', arguments: '{}' }] },
    { id: 'result', role: 'tool', segments: [{ type: 'tool-result', callId: 'call-1', content: [{ type: 'text', text: 'ok' }, { type: 'image', url: 'https://example.test/result.png' }] }] },
    { id: 'refusal', role: 'assistant', segments: [{ type: 'refusal', text: 'Cannot do that.' }] },
  ]) }
  const snapshot = structuredClone(context)
  const requests: Record<string, unknown>[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    if (request.url.endsWith('/responses'))
      return sse(completed([]))
    return sse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: context })
  await streamFrom({
    model: 'test',
    chatProvider: {
      generation: model => ({
        protocol: 'chat-completions',
        model: chat({ model, baseURL: 'https://example.test/v1/', fetch }),
        config: { model, baseURL: 'https://example.test/v1/' },
      }),
    },
    conversation: context,
  })
  expect(requests[0].input).toEqual([
    { type: 'message', role: 'user', content: 'Domain event: clock\n{\n  "hour": 12\n}' },
    { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call-1', output: [{ type: 'input_text', text: 'ok' }, { type: 'input_image', image_url: 'https://example.test/result.png' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Cannot do that.' }] },
  ])
  expect(requests[1].messages).toEqual([
    { role: 'user', content: 'Domain event: clock\n{\n  "hour": 12\n}' },
    { role: 'assistant', content: '', tool_calls: [{ type: 'function', id: 'call-1', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call-1', content: 'ok' },
    { role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, { type: 'image_url', image_url: { url: 'https://example.test/result.png' } }] },
    { role: 'assistant', content: '', refusal: 'Cannot do that.' },
  ])
  expect(context).toEqual(snapshot)
})

it('replays native state only for the same provider, endpoint, model and conversation', async () => {
  const native: WireItem[] = [
    { type: 'reasoning', id: 'rs-1', summary: [], encrypted_content: 'opaque' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
  ]
  const requests: { input: WireItem[] }[] = []
  let generatedTurn: AssistantTurn | undefined
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed(native))
  }
  const options = { providerId: 'provider-1', requestCorrelation: { conversationId: 'session-1', turnId: 'round-1' } }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: [] }, options: { ...options, onGeneratedTurn: (turn) => {
    generatedTurn = turn
  } } })
  expect(generatedTurn).toBeDefined()
  if (!generatedTurn)
    throw new Error('Expected a completed generated turn')
  const context = { turns: [structuredClone(generatedTurn)] }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: context, options: { ...options, requestCorrelation: { ...options.requestCorrelation, turnId: 'round-2' } } })
  expect(requests[1].input).toEqual(native)
  for (const change of [
    { model: 'different', chatProvider: provider(fetch), options },
    { model: 'test', chatProvider: provider(fetch), options: { ...options, providerId: 'provider-2' } },
    { model: 'test', chatProvider: provider(fetch), options: { ...options, requestCorrelation: { conversationId: 'session-2', turnId: 'round-1' } } },
    { model: 'test', chatProvider: provider(fetch, 'https://another.test/v1/'), options },
  ]) {
    await streamFrom({ ...change, conversation: context })
    expect(requests.at(-1)?.input).toEqual([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }])
  }
})

// https://github.com/moeru-ai/airi/pull/2477
it('replays unknown provider items without filtering their fields through a partial schema', async () => {
  const native = { type: 'future_native_tool', id: 'native-1', status: 'provider-status', payload: { opaque: ['state'] } }
  const answer: WireItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }
  const requests: unknown[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed([native, answer]))
  }
  const context: Conversation = { turns: [] }
  await streamFrom({
    model: 'test',
    chatProvider: provider(fetch),
    conversation: context,
    options: { onGeneratedTurn: (turn) => {
      context.turns.push(turn)
    } },
  })
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: context })
  expect(requests[1]).toMatchObject({ input: [native, answer] })
  await expect(streamFrom({ model: 'different', chatProvider: provider(fetch), conversation: context })).rejects.toThrow('cannot be projected')
  expect(requests).toHaveLength(2)
})

it.each(['openai', 'openai-compatible'] as const)('sends %s BYOK requests directly without the AIRI backend', async (id) => {
  const definition = getDefinedProvider(id)!
  const instance = await definition.createProvider({
    api: 'responses',
    apiKey: 'test-user-key',
    baseUrl: 'https://byok.example/v1/',
  })
  if (!('generation' in instance))
    throw new Error('Expected a Responses provider')
  const answer: WireItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello.' }] }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const request = input instanceof Request ? input : new Request(input)
    expect(request.url).toBe('https://byok.example/v1/responses')
    expect(request.headers.get('Authorization')).toBe('Bearer test-user-key')
    expect(JSON.parse(await request.text())).toMatchObject({
      model: 'byok-model',
      store: false,
      input: [{ type: 'message', role: 'user', content: 'Hello' }],
    })
    return sse(completed([answer]))
  })
  try {
    await streamFrom({
      model: 'byok-model',
      chatProvider: instance,
      conversation: { turns: readTurns([{ id: 'user', role: 'user', segments: [{ type: 'text', text: 'Hello' }] }]) },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  }
  finally {
    fetchMock.mockRestore()
  }
})

it('runs hosted search and local tools together, then replays native search Items', async () => {
  const search: WireItem = { type: 'web_search_call', id: 'search-1', status: 'completed', action: { type: 'search', queries: ['weather'] } }
  const call: WireItem = { type: 'function_call', id: 'fc-1', call_id: 'local-1', name: 'local', arguments: '{}' }
  const answer: WireItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sunny.', annotations: [{ type: 'url_citation', url: 'https://weather.example/report', title: 'Weather report', start_index: 0, end_index: 6 }] }] }
  const requests: { input: WireItem[], tools: unknown[] }[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed(requests.length === 1 ? [search, call] : [answer]))
  }
  const nativeProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: true,
      model: responses({ model, baseURL: 'https://example.test/v1/', fetch }),
      config: { model, baseURL: 'https://example.test/v1/' },
    }),
  }
  const onStreamEvent = vi.fn()
  const execute = vi.fn(async () => 'ok')
  let generatedTurn: AssistantTurn | undefined
  await streamFrom({
    model: 'test',
    chatProvider: nativeProvider,
    conversation: { turns: [] },
    options: {
      onStreamEvent,
      onGeneratedTurn: (turn) => {
        generatedTurn = turn
      },
      tools: [tool({ name: 'local', description: 'Local tool', inputSchema: { type: 'object', properties: {} }, execute })],
    },
  })
  expect(execute).toHaveBeenCalledOnce()
  expect(requests[0].tools).toContainEqual({ type: 'web_search' })
  expect(requests[0].tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'local' }))
  expect(requests[1].input).toEqual([search, call, { type: 'function_call_output', call_id: 'local-1', output: 'ok' }])
  expect(onStreamEvent).toHaveBeenCalledWith({ type: 'search', id: 'search-1', status: 'completed' })
  expect(onStreamEvent).toHaveBeenCalledWith({ type: 'citations', citations: [{ url: 'https://weather.example/report', title: 'Weather report', startIndex: 0, endIndex: 6 }] })
  if (!generatedTurn)
    throw new Error('Expected settled generated turn')
  expect(generatedTurn.rounds.at(-1)?.content[0]).toMatchObject({ type: 'text', text: 'Sunny.', citations: [{ title: 'Weather report' }] })
  await streamFrom({ model: 'test', chatProvider: nativeProvider, conversation: { turns: [structuredClone(generatedTurn)] } })
  expect(requests[2].input).toEqual([...requests[1].input, answer])
})

it('does not send hosted search when disabled', async () => {
  const fetch: Fetch = async (request) => {
    expect(JSON.parse(await request.text()).tools).toBeUndefined()
    return sse(completed([]))
  }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: [] } })
})

// https://github.com/moeru-ai/airi/pull/2200
it('preserves sampling controls when routing through either protocol adapter', async () => {
  const requests: unknown[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return request.url.endsWith('/responses')
      ? sse(completed([]))
      : sse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  }
  const context: Conversation = { turns: [] }
  const options = { temperature: 0, topP: 0.8 }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: context, options })
  await streamFrom({
    model: 'test',
    chatProvider: {
      generation: model => ({
        protocol: 'chat-completions',
        model: chat({ model, baseURL: 'https://example.test/v1/', fetch }),
        config: { model, baseURL: 'https://example.test/v1/' },
      }),
    },
    conversation: context,
    options,
  })
  expect(requests).toHaveLength(2)
  expect(requests[0]).toMatchObject({ temperature: 0, top_p: 0.8 })
  expect(requests[1]).toMatchObject({ temperature: 0, top_p: 0.8 })
})

// https://github.com/moeru-ai/airi/pull/2477
it('groups parallel tool calls in one round and keeps repeated calls in later rounds distinct', async () => {
  const gate = Promise.withResolvers<void>()
  const started: string[] = []
  const execute = vi.fn(async (input: unknown) => {
    if (typeof input !== 'object' || input === null || !('city' in input) || typeof input.city !== 'string')
      throw new Error('Expected a city')
    const city = input.city
    started.push(city)
    if (started.length === 2)
      gate.resolve()
    await gate.promise
    return `${city}: sunny`
  })
  const call = (id: string, city: string): WireItem => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name: 'weather', arguments: JSON.stringify({ city }) })
  const requests: unknown[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    if (requests.length === 1)
      return sse(completed([call('a', 'Paris'), call('b', 'Tokyo')]))
    if (requests.length === 2)
      return sse(completed([call('c', 'London')]))
    return sse(completed([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All sunny.' }] }]))
  }
  let generatedTurn: AssistantTurn | undefined
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: [] }, options: {
    requestCorrelation: { conversationId: 'conversation', turnId: 'turn', runId: 'run' },
    tools: [tool({ name: 'weather', inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, execute })],
    onGeneratedTurn: (turn) => { generatedTurn = turn },
  } })
  expect(generatedTurn?.id).toBe('turn')
  expect(generatedTurn?.runId).toBe('run')
  expect(generatedTurn?.rounds.map(round => round.toolInvocations.length)).toEqual([2, 1, 0])
  expect(generatedTurn?.rounds[0].toolInvocations.map(call => call.execution)).toEqual([
    { status: 'succeeded', output: [{ type: 'text', text: 'Paris: sunny' }] },
    { status: 'succeeded', output: [{ type: 'text', text: 'Tokyo: sunny' }] },
  ])
  expect(new Set(generatedTurn?.rounds.flatMap(round => round.toolInvocations.map(call => call.id))).size).toBe(3)
  expect(execute).toHaveBeenCalledTimes(3)
})

// https://github.com/moeru-ai/airi/pull/2477
it('preserves readable content and raw items when another item cannot be projected', async () => {
  const unknown = { type: 'future_native_item', id: 'future-1', payload: 'opaque' }
  const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Visible answer' }] }
  const requests: { input: unknown[] }[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed([unknown, answer]))
  }
  const conversation: Conversation = { turns: [] }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation, options: { onGeneratedTurn: (turn) => {
    conversation.turns.push(turn)
  } } })
  const turn = conversation.turns[0]
  if (turn.type !== 'assistant')
    throw new Error('Expected assistant turn')
  expect(turn.rounds[0].content).toEqual([{ type: 'text', text: 'Visible answer', citations: undefined }])
  expect(turn.rounds[0].projectionIssues).toEqual(['Unsupported provider output item: future_native_item'])
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation })
  expect(requests[1].input).toEqual([unknown, answer])
  await expect(streamFrom({ model: 'different', chatProvider: provider(fetch), conversation })).rejects.toThrow('cannot be projected')
  expect(requests).toHaveLength(2)
})

// https://github.com/moeru-ai/airi/pull/2477
it.each(['chat-completions', 'responses'] as const)('overrides headers without duplicate credentials for %s', async (protocol) => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const request = input instanceof Request ? input : new Request(input)
    expect(request.headers.get('authorization')).toBe('Bearer override')
    expect(request.headers.get('x-custom')).toBe('new')
    return protocol === 'responses' ? sse(completed([])) : sse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  })
  const chatProvider: GenerationProvider = {
    generation: model => protocol === 'responses'
      ? {
          protocol,
          webSearch: false,
          model: responses({ model, apiKey: 'sdk-key', baseURL: 'https://example.test/v1/', headers: { 'authorization': 'Bearer configured', 'X-Custom': 'old' } }),
          config: { model, apiKey: 'sdk-key', baseURL: 'https://example.test/v1/', headers: { 'authorization': 'Bearer configured', 'X-Custom': 'old' } },
        }
      : {
          protocol,
          model: chat({ model, apiKey: 'sdk-key', baseURL: 'https://example.test/v1/', headers: { 'authorization': 'Bearer configured', 'X-Custom': 'old' } }),
          config: { model, apiKey: 'sdk-key', baseURL: 'https://example.test/v1/', headers: { 'authorization': 'Bearer configured', 'X-Custom': 'old' } },
        },
  }
  try {
    await streamFrom({ model: 'test', chatProvider, conversation: { turns: [] }, options: { headers: { 'Authorization': 'Bearer override', 'x-custom': 'new' } } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  }
  finally {
    fetchMock.mockRestore()
  }
})

it.each(['chat-completions', 'responses'] as const)('sends request headers through the provider fetch for %s', async (protocol) => {
  // ROOT CAUSE:
  // Request headers rebuilt the model from its config, so the model lost its own fetch.
  // The official provider signs requests in that fetch, so requests with session headers lost the sign-in.
  // xsAI now takes headers per call, and the model keeps its fetch.
  const requests: Request[] = []
  const fetch: Fetch = async (request) => {
    requests.push(request)
    return protocol === 'responses' ? sse(completed([])) : sse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
  }
  const options = { model: 'test', baseURL: 'https://example.test/v1/', headers: { 'x-configured': 'yes' }, fetch }
  const chatProvider: GenerationProvider = {
    generation: model => protocol === 'responses'
      ? { protocol, webSearch: false, model: responses({ ...options, model }), config: { ...options, model } }
      : { protocol, model: chat({ ...options, model }), config: { ...options, model } },
  }

  await streamFrom({ model: 'test', chatProvider, conversation: { turns: [] }, options: { headers: { 'x-airi-round-id': 'round' } } })

  expect(requests).toHaveLength(1)
  expect(requests[0].headers.get('x-configured')).toBe('yes')
  expect(requests[0].headers.get('x-airi-round-id')).toBe('round')
})

// https://github.com/moeru-ai/airi/pull/2477
it('keeps native history when only request credentials change (PR #2477)', async () => {
  const requests: { input: WireItem[] }[] = []
  let apiKey = 'first-account-key'
  const reasoning: WireItem = { type: 'reasoning', id: 'reasoning', summary: [], encrypted_content: 'private-state' }
  const answer: WireItem = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const request = input instanceof Request ? input : new Request(input)
    requests.push(JSON.parse(await request.text()))
    return sse(completed([reasoning, answer]))
  })
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: false,
      model: responses({ model, apiKey, baseURL: 'https://example.test/v1/' }),
      config: { model, apiKey, baseURL: 'https://example.test/v1/' },
    }),
  }
  const conversation: Conversation = { turns: [] }
  try {
    await streamFrom({ model: 'test', chatProvider, conversation, options: { onGeneratedTurn: (turn) => {
      conversation.turns.push(turn)
    } } })
    await streamFrom({ model: 'test', chatProvider, conversation, options: { headers: { 'x-airi-round-id': 'next-round' } } })
    expect(requests[1].input).toEqual([reasoning, answer])
    apiKey = 'second-account-key'
    await streamFrom({ model: 'test', chatProvider, conversation })
    expect(requests[2].input).toEqual([reasoning, answer])
    expect(JSON.stringify(conversation)).not.toContain('first-account-key')
  }
  finally {
    fetchMock.mockRestore()
  }
})

// https://github.com/moeru-ai/airi/pull/2477#discussion_r3964857174
it('translates v1 tool content arrays to wire parts and AIRI tool-result events', async () => {
  const output = [
    { type: 'text' as const, text: 'image' },
    { type: 'image' as const, data: 'https://example.test/image.png', detail: 'low' as const },
  ]
  const requests: { input: WireItem[] }[] = []
  const events: unknown[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(completed(requests.length === 1 ? [{ type: 'function_call', id: 'fc-1', call_id: 'read', name: 'read', arguments: '{}' }] : []))
  }
  await streamFrom({ model: 'test', chatProvider: provider(fetch), conversation: { turns: [] }, options: {
    tools: [tool({ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => output })],
    onStreamEvent: (event) => { events.push(event) },
  } })
  expect(requests[1].input.at(-1)).toEqual({
    type: 'function_call_output',
    call_id: 'read',
    output: [
      { type: 'input_text', text: 'image' },
      { type: 'input_image', image_url: 'https://example.test/image.png', detail: 'low' },
    ],
  })
  expect(events).toContainEqual({
    type: 'tool-result',
    toolCallId: 'read',
    result: [
      { type: 'text', text: 'image' },
      { type: 'image_url', image_url: { url: 'https://example.test/image.png', detail: 'low' } },
    ],
  })
})

// https://github.com/moeru-ai/airi/pull/2477#discussion_r3959733235
it('groups parallel Responses tool calls in one assistant message after a protocol change (PR #2477)', async () => {
  const calls: WireItem[] = ['first', 'second'].map(call_id => ({ type: 'function_call', id: `fc_${call_id}`, call_id, name: 'read', arguments: '{}' }))
  let requests = 0
  const conversation: Conversation = { turns: [] }
  await streamFrom({ model: 'test', chatProvider: provider(async () => sse(completed(++requests === 1 ? calls : []))), conversation, options: {
    tools: [tool({ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => 'done' })],
    onGeneratedTurn: (turn) => { conversation.turns.push(turn) },
  } })
  const chatFetch = vi.fn<Fetch>(async (request) => {
    const body = JSON.parse(await request.text())
    expect(body.messages.map((message: { role: string }) => message.role)).toEqual(['assistant', 'tool', 'tool'])
    expect(body.messages[0].tool_calls.map((call: { id: string }) => call.id)).toEqual(['first', 'second'])
    expect(body.messages.slice(1).map((message: { tool_call_id: string }) => message.tool_call_id)).toEqual(['first', 'second'])
    return sse([{ choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] }])
  })
  await streamFrom({
    model: 'test',
    conversation,
    chatProvider: {
      generation: model => ({
        protocol: 'chat-completions',
        model: chat({ model, baseURL: 'https://example.test/v1/', fetch: chatFetch }),
        config: { model, baseURL: 'https://example.test/v1/' },
      }),
    },
  })
  expect(chatFetch).toHaveBeenCalledTimes(1)
})
