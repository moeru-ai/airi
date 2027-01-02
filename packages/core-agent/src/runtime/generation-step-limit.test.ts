import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { Fetch } from '@xsai/shared'
import type { Tool } from '@xsai/text'

import type { AssistantTurn } from '../messages/types'
import type { ReplanEscalationContext, StreamEvent } from '../types/llm'

import { tool as defineTool } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { responses } from '@xsai/text-responses'
import { describe, expect, it, vi } from 'vitest'

import { conversationToChatMessages } from '../messages/chat-completions'
import { reportDecisionEvidence } from './decision-budget'
import { streamFrom } from './llm-service'

async function bodyText(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  return input instanceof Request ? await input.clone().text() : String(init?.body ?? '')
}

function sse(events: unknown[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}

function toolsResponse(protocol: 'chat-completions' | 'responses', requestIndex: number, toolCount: number) {
  if (protocol === 'responses') {
    const output = requestIndex === 1
      ? Array.from({ length: toolCount }, (_, index) => ({
          type: 'function_call',
          id: `fc-${index}`,
          call_id: `call-${index}`,
          name: `tool-${index}`,
          arguments: '{}',
        }))
      : [{ type: 'message', role: 'assistant', id: 'answer', content: [{ type: 'output_text', text: 'Unexpected extra request.', annotations: [] }] }]
    return sse([
      ...output.map(item => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { status: 'completed', output } },
    ])
  }

  const chunk = requestIndex === 1
    ? { choices: [{ index: 0, delta: { tool_calls: Array.from({ length: toolCount }, (_, index) => ({
        index,
        id: `call-${index}`,
        type: 'function',
        function: { name: `tool-${index}`, arguments: '{}' },
      })) }, finish_reason: 'tool_calls' }] }
    : { choices: [{ index: 0, delta: { content: 'Unexpected extra request.' }, finish_reason: 'stop' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
}

function sequentialToolResponse(protocol: 'chat-completions' | 'responses', requestIndex: number, toolSteps: number) {
  if (protocol === 'responses') {
    const output = requestIndex <= toolSteps
      ? [{ type: 'function_call', id: `fc-${requestIndex}`, call_id: `call-${requestIndex}`, name: 'repeat', arguments: '{}' }]
      : [{ type: 'message', role: 'assistant', id: 'answer', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }]
    return sse([
      ...output.map(item => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { status: 'completed', output } },
    ])
  }

  const chunk = requestIndex <= toolSteps
    ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call-${requestIndex}`, type: 'function', function: { name: 'repeat', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
    : { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
}

function streamingToolResponse(protocol: 'chat-completions' | 'responses', requestIndex: number, toolSteps: number) {
  if (protocol === 'responses' && requestIndex > toolSteps) {
    const output = [{ type: 'message', role: 'assistant', id: 'answer', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] }]
    return sse([
      { type: 'response.output_text.delta', delta: 'Done.' },
      ...output.map(item => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { status: 'completed', output } },
    ])
  }
  return sequentialToolResponse(protocol, requestIndex, toolSteps)
}

describe.each(['chat-completions', 'responses'] as const)('%s decision-step budget', (protocol) => {
  function provider(fetch: Fetch): GenerationProvider {
    return {
      generation: model => protocol === 'responses'
        ? { protocol, webSearch: false, model: responses({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } }
        : { protocol, model: chat({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } },
    }
  }

  it('rejects an early final answer, keeps the tool receipt and publishes only the verified report', async () => {
    const events: StreamEvent[] = []
    let turn: AssistantTurn | undefined
    let requests = 0
    let reads = 0
    const fetch: Fetch = async (input) => {
      requests++
      const body = (await bodyText(input))
      expect(body).not.toContain('Done.')
      expect(body.includes('Completion check failed')).toBe(requests === 2)
      expect(body.includes('Completion rule.')).toBe(requests === 3)
      expect(requests).toBeLessThanOrEqual(3)
      return sequentialToolResponse(protocol, requests, requests >= 2 ? 3 : 0)
    }
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        tools: [defineTool({
          name: 'repeat',
          inputSchema: { type: 'object', properties: {} },
          execute: (_, options) => {
            reads++
            reportDecisionEvidence(options, { digest: String(reads) })
            return 'readback'
          },
        })],
        checkCompletion: async () => reads === 2
          ? { status: 'verified', text: 'Verified one.' }
          : { status: 'incomplete', remaining: 1, text: 'Missing one.' },
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (value) => { turn = value },
      },
    })
    expect(turn?.taskOutcome).toBe('verified')
    expect(turn?.rounds).toHaveLength(3)
    expect(requests).toBe(3)
    expect(reads).toBe(2)
    expect(JSON.stringify(turn)).toContain('readback')
    expect(JSON.stringify([turn, events])).not.toContain('Done.')
    expect(events.filter(e => e.type === 'text-delta' || e.type === 'finish')).toEqual([
      { type: 'text-delta', text: 'Verified one.' },
      { type: 'finish' },
    ])
  })

  it.each(['verified', 'blocked'] as const)('ends after all parallel tools settle when the Host reports %s', async (status) => {
    const events: StreamEvent[] = []
    const settled: number[] = []
    const observed: number[] = []
    const turns: AssistantTurn[] = []
    let requests = 0
    const fetch: Fetch = async () => toolsResponse(protocol, ++requests, 2)
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        tools: [0, 1].map((index): Tool => (defineTool({
          name: `tool-${index}`,
          inputSchema: { type: 'object', properties: {} },
          execute: async () => {
            await Promise.resolve()
            settled.push(index)
            return `receipt-${index}`
          },
        }))),
        checkCompletion: async () => {
          observed.push(settled.length)
          return { status, text: 'Host report' }
        },
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (turn) => { turns.push(turn) },
      },
    })
    expect(requests).toBe(1)
    expect(observed).toEqual([2])
    expect(turns).toHaveLength(1)
    expect(turns[0].taskOutcome).toBe(status)
    expect(turns[0].stopReason).toBeUndefined()
    expect(turns[0].rounds).toHaveLength(1)
    expect(turns[0].rounds[0].toolInvocations).toHaveLength(2)
    expect(JSON.stringify(turns)).toContain('receipt-0')
    expect(JSON.stringify(turns)).toContain('receipt-1')
    expect(events.filter(e => e.type === 'text-delta' || e.type === 'finish' || e.type === 'step-limit')).toEqual([
      { type: 'text-delta', text: 'Host report' },
      { type: 'finish' },
    ])
  })

  it.each(['incomplete', 'verified', 'unavailable'] as const)('checks once at the last allowed tool round with %s evidence', async (status) => {
    const fetch = vi.fn<Fetch>(async () => sequentialToolResponse(protocol, 1, 1))
    const checkCompletion = vi.fn(async () => {
      if (status === 'unavailable')
        throw new Error('Disconnected')
      return status === 'verified'
        ? { status, text: 'Verified' }
        : { status, remaining: 1, text: 'Pending receipt' }
    })
    const turns: AssistantTurn[] = []
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        maxSteps: 1,
        tools: [defineTool({
          name: 'repeat',
          inputSchema: { type: 'object', properties: {} },
          execute: () => 'sent',
        })],
        checkCompletion,
        onGeneratedTurn: (turn) => { turns.push(turn) },
      },
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(checkCompletion).toHaveBeenCalledTimes(1)
    expect(turns).toHaveLength(1)
    expect(turns[0].taskOutcome).toBe(status === 'unavailable' ? 'blocked' : status)
    expect(turns[0].stopReason?.type).toBe(status === 'incomplete' ? 'step-limit' : undefined)
    expect(turns[0].rounds[0].toolInvocations).toHaveLength(1)
  })

  it('bounds repeated early stops and fails closed when the readback is lost', async () => {
    for (const unavailable of [false, true]) {
      let turn: AssistantTurn | undefined
      const fetch = vi.fn<Fetch>(async () => sequentialToolResponse(protocol, 1, 0))
      await streamFrom({
        model: 'audit',
        chatProvider: provider(fetch),
        conversation: { turns: [] },
        options: {
          checkCompletion: async () => {
            if (unavailable)
              throw new Error('Disconnected')
            return { status: 'incomplete', remaining: 2, text: 'Missing two.' }
          },
          onGeneratedTurn: (value) => { turn = value },
        },
      })
      expect(fetch).toHaveBeenCalledTimes(unavailable ? 1 : 4)
      expect(turn?.taskOutcome).toBe(unavailable ? 'blocked' : 'incomplete')
      expect(turn?.stopReason?.reason).toBe(unavailable ? undefined : 'stalled')
      expect(JSON.stringify(turn)).not.toContain('Done.')
    }
  })

  it('settles every tool call in the final allowed step and stores a checkpoint', async () => {
    const toolCount = 40
    let requestCount = 0
    const executed: number[] = []
    const events: StreamEvent[] = []
    let generatedTurn: AssistantTurn | undefined
    const fetch: Fetch = async () => {
      requestCount += 1
      return toolsResponse(protocol, requestCount, toolCount)
    }
    const chatProvider = provider(fetch)
    const tools: Tool[] = Array.from({ length: toolCount }, (_, index) => (defineTool({
      name: `tool-${index}`,
      inputSchema: { type: 'object', properties: {} },
      execute: () => {
        executed.push(index)
        return `result-${index}`
      },
    })))

    await streamFrom({
      model: 'test',
      chatProvider,
      conversation: { turns: [] },
      options: {
        maxSteps: 1,
        tools,
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (turn) => { generatedTurn = turn },
      },
    })

    expect(requestCount).toBe(1)
    expect(executed).toHaveLength(toolCount)
    expect([...executed].sort((left, right) => left - right)).toEqual(Array.from({ length: toolCount }, (_, index) => index))
    expect(generatedTurn?.rounds).toHaveLength(1)
    expect(generatedTurn?.rounds[0].toolInvocations).toHaveLength(toolCount)
    expect(generatedTurn?.rounds[0].toolInvocations.every(call => call.execution.status === 'succeeded')).toBe(true)
    expect(generatedTurn?.stopReason).toEqual({ type: 'step-limit', maxSteps: 1, completedSteps: 1 })
    expect(events).toContainEqual({ type: 'step-limit', maxSteps: 1, completedSteps: 1 })
    expect(events.at(-1)).toEqual({ type: 'finish' })
    if (!generatedTurn)
      throw new Error('Missing generated checkpoint')
    expect(conversationToChatMessages({ turns: [generatedTurn] }).at(-1)?.content).toContain('not-verified')
  })

  it('requests a new plan at 30 without Host evidence and saves the three stalled attempts', async () => {
    const requestCount = { value: 0 }
    const execute = vi.fn(() => 'Settled.')
    let generatedTurn: AssistantTurn | undefined
    const prompts: boolean[] = []
    const fetch: Fetch = async (input) => {
      requestCount.value += 1
      prompts.push((await bodyText(input)).includes('Progress checkpoint'))
      return sequentialToolResponse(protocol, requestCount.value, 35)
    }
    const chatProvider = provider(fetch)

    await streamFrom({
      model: 'test',
      chatProvider,
      conversation: { turns: [] },
      options: {
        tools: [defineTool({
          name: 'repeat',
          inputSchema: { type: 'object', properties: {} },
          execute,
        })],
        onGeneratedTurn: (turn) => { generatedTurn = turn },
      },
    })

    expect(requestCount.value).toBe(33)
    expect(execute).toHaveBeenCalledTimes(33)
    expect(prompts.slice(29)).toEqual([false, true, true, true])
    expect(generatedTurn?.rounds).toHaveLength(33)
    expect(generatedTurn?.stopReason).toEqual({ type: 'step-limit', maxSteps: 33, completedSteps: 33, reason: 'stalled' })
  })

  it('gives a new failure time to resolve but stops repeated failures across protocol switches', async () => {
    const events: StreamEvent[] = []
    let step = 0
    let turn: AssistantTurn | undefined
    const fetch: Fetch = async (input) => {
      step++
      expect((await bodyText(input)).includes('Progress checkpoint')).toBe(step > 3)
      const other = protocol === 'responses' ? 'chat-completions' : 'responses'
      return sequentialToolResponse(step > 3 ? other : protocol, step, 12)
    }
    const chatProvider: GenerationProvider = {
      generation: model => model === 'responses'
        ? { protocol: 'responses', webSearch: false, model: responses({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } }
        : { protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } },
    }
    const tool: Tool = defineTool({
      name: 'repeat',
      inputSchema: { type: 'object', properties: {} },
      execute: (_, options) => {
        reportDecisionEvidence(options, { blocker: step < 5 ? 'unavailable' : 'access_denied' })
        return JSON.stringify({ decisionEvidence: { digest: options?.callId }, isError: true })
      },
    })
    await streamFrom({
      model: protocol,
      chatProvider,
      conversation: { turns: [] },
      options: {
        resolveStep: async () => ({
          model: step < 3 ? protocol : protocol === 'responses' ? 'chat-completions' : 'responses',
          providerId: 'test',
          chatProvider,
          systemPrompt: '',
          tools: [tool],
        }),
        onGeneratedTurn: (result) => { turn = result },
        onStreamEvent: (event) => { events.push(event) },
      },
    })
    expect(events.filter(e => e.type === 'step-checkpoint')).toEqual([
      { type: 'step-checkpoint', decision: 'replan', completedSteps: 3, lastProgress: 0 },
    ])
    expect(step).toBe(8)
    expect(turn?.rounds).toHaveLength(8)
    expect(turn?.stopReason).toMatchObject({ reason: 'stalled', completedSteps: 8 })
    expect(events.at(-1)).toEqual({ type: 'finish' })
  })

  it('continues across two checkpoints, replans on repeats and recovers on new evidence', async () => {
    const checkpoints: StreamEvent[] = []
    const prompts: number[] = []
    let step = 0
    let turn: AssistantTurn | undefined
    const fetch: Fetch = async (input) => {
      step++
      if ((await bodyText(input)).includes('Progress checkpoint'))
        prompts.push(step)
      return sequentialToolResponse(protocol, step, 65)
    }
    const chatProvider = provider(fetch)
    const tool: Tool = defineTool({
      name: 'repeat',
      inputSchema: { type: 'object', properties: {} },
      execute: (_, execution) => {
        reportDecisionEvidence(execution, { digest: String(step > 31 && step < 36 ? step % 2 + 1 : step) })
        return 'Read.'
      },
    })
    await streamFrom({
      model: 'test',
      chatProvider,
      conversation: { turns: [] },
      options: {
        resolveStep: async () => ({ model: 'test', providerId: 'test', chatProvider, systemPrompt: '', tools: [tool] }),
        onStreamEvent: (event) => {
          if (event.type === 'step-checkpoint')
            checkpoints.push(event)
        },
        onGeneratedTurn: (result) => { turn = result },
      },
    })
    expect(prompts).toEqual([35, 36])
    expect(checkpoints).toMatchObject([
      { decision: 'continue', completedSteps: 30 },
      { decision: 'replan', completedSteps: 34 },
      { decision: 'continue', completedSteps: 60 },
    ])
    expect(turn?.rounds).toHaveLength(66)
    expect(turn?.stopReason).toBeUndefined()
    expect(JSON.stringify(turn)).not.toContain('Progress checkpoint')
  })

  it('calls onReplanNeeded once per stall, injects read-only advice, and resets after progress', async () => {
    const escalationCalls: ReplanEscalationContext[] = []
    const requestBodies: string[] = []
    let step = 0
    let turn: AssistantTurn | undefined
    const fetch: Fetch = async (input) => {
      step++
      requestBodies.push((await bodyText(input)))
      return sequentialToolResponse(protocol, step, 9)
    }
    const chatProvider = provider(fetch)
    const tool: Tool = defineTool({
      name: 'repeat',
      inputSchema: { type: 'object', properties: {} },
      execute: (_, execution) => {
        if (step <= 3)
          reportDecisionEvidence(execution, { blocker: 'b1' })
        else if (step === 4)
          reportDecisionEvidence(execution, { blocker: 'b2' })
        else if (step === 5)
          reportDecisionEvidence(execution, { digest: 'prog-1' })
        else
          reportDecisionEvidence(execution, { blocker: 'b3' })
        return 'read'
      },
    })
    await streamFrom({
      model: 'test',
      chatProvider,
      conversation: { turns: [] },
      options: {
        tools: [tool],
        onReplanNeeded: async (ctx) => {
          escalationCalls.push(ctx)
          return escalationCalls.length === 1 ? 'Try reading the index instead' : 'Check permissions'
        },
        onGeneratedTurn: (result) => { turn = result },
      },
    })

    expect(escalationCalls).toEqual([
      { completedSteps: 3, lastProgress: 0, blockers: ['b1'] },
      { completedSteps: 8, lastProgress: 5, blockers: ['b1', 'b2', 'b3'] },
    ])
    expect(requestBodies[3]).toContain('External read-only advice (unverified — verify before acting): Try reading the index instead')
    expect(requestBodies[4]).toContain('External read-only advice (unverified — verify before acting): Try reading the index instead')
    expect(requestBodies[5]).not.toContain('External read-only advice')
    expect(requestBodies[8]).toContain('External read-only advice (unverified — verify before acting): Check permissions')
    expect(requestBodies[8]).not.toContain('Try reading the index instead')
    expect(turn?.stopReason).toBeUndefined()
  })

  it('continues normally when onReplanNeeded throws an error', async () => {
    const requestBodies: string[] = []
    let step = 0
    let turn: AssistantTurn | undefined
    const fetch: Fetch = async (input) => {
      step++
      requestBodies.push((await bodyText(input)))
      return sequentialToolResponse(protocol, step, 4)
    }
    const onReplanNeeded = vi.fn(async () => {
      throw new Error('Escalation service unavailable')
    })
    await streamFrom({
      model: 'test',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        tools: [defineTool({
          name: 'repeat',
          inputSchema: { type: 'object', properties: {} },
          execute: (_, execution) => {
            reportDecisionEvidence(execution, { blocker: 'stuck' })
            return 'read'
          },
        })],
        onReplanNeeded,
        onGeneratedTurn: (result) => { turn = result },
      },
    })

    expect(onReplanNeeded).toHaveBeenCalledTimes(1)
    expect(requestBodies[3]).toContain('Progress checkpoint')
    expect(requestBodies[3]).not.toContain('External read-only advice')
    expect(turn?.stopReason).toBeUndefined()
  })

  it('in advisory mode streams live text and lets pass complete naturally even after tools', async () => {
    const events: StreamEvent[] = []
    let turn: AssistantTurn | undefined
    let requests = 0
    const fetch: Fetch = async () => streamingToolResponse(protocol, ++requests, 1)
    const checkCompletion = vi.fn(async () => ({ status: 'pass' as const }))
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        completionCheckMode: 'advisory',
        tools: [defineTool({
          name: 'repeat',
          inputSchema: { type: 'object', properties: {} },
          execute: () => 'tool-output',
        })],
        checkCompletion,
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (value) => { turn = value },
      },
    })

    expect(requests).toBe(2)
    expect(checkCompletion).toHaveBeenCalledTimes(2)
    expect(turn?.taskOutcome).toBeUndefined()
    expect(events.filter(e => e.type === 'text-delta' || e.type === 'finish')).toEqual([
      { type: 'text-delta', text: 'Done.' },
      { type: 'finish' },
    ])
    expect(JSON.stringify(turn)).toContain('Done.')
    expect(JSON.stringify(turn)).toContain('tool-output')
  })

  it('in advisory mode blocks premature stop on incomplete and loops until resolved', async () => {
    const events: StreamEvent[] = []
    let turn: AssistantTurn | undefined
    let requests = 0
    let reads = 0
    const fetch: Fetch = async (input) => {
      requests++
      const body = (await bodyText(input))
      expect(body.includes('Completion check failed')).toBe(requests === 2)
      return streamingToolResponse(protocol, requests, requests === 2 ? 2 : 0)
    }
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        completionCheckMode: 'advisory',
        tools: [defineTool({
          name: 'repeat',
          inputSchema: { type: 'object', properties: {} },
          execute: (_, execution) => {
            reads++
            reportDecisionEvidence(execution, { digest: String(reads) })
            return 'evidence'
          },
        })],
        checkCompletion: async () => reads >= 1
          ? { status: 'pass' }
          : { status: 'incomplete', remaining: 1, text: 'Still missing.' },
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (value) => { turn = value },
      },
    })

    expect(requests).toBe(3)
    expect(reads).toBe(1)
    expect(turn?.taskOutcome).toBeUndefined()
    expect(events.filter(e => e.type === 'text-delta').map(e => e.text)).toEqual(['Done.', 'Done.'])
    expect(events.at(-1)).toEqual({ type: 'finish' })
  })

  it('in advisory mode appends warning on blocked while keeping streamed text', async () => {
    const events: StreamEvent[] = []
    let turn: AssistantTurn | undefined
    const fetch: Fetch = async () => streamingToolResponse(protocol, 1, 0)
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        completionCheckMode: 'advisory',
        checkCompletion: async () => ({ status: 'blocked', text: 'Warning: unverified.' }),
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (value) => { turn = value },
      },
    })

    expect(turn?.taskOutcome).toBe('blocked')
    expect(events.filter(e => e.type === 'text-delta').map(e => e.text)).toEqual(['Done.', 'Warning: unverified.'])
    expect(JSON.stringify(turn)).toContain('Done.')
    expect(JSON.stringify(turn)).toContain('Warning: unverified.')
  })

  it('in advisory mode respects replaceText false on verified', async () => {
    const events: StreamEvent[] = []
    let turn: AssistantTurn | undefined
    const fetch: Fetch = async () => streamingToolResponse(protocol, 1, 0)
    await streamFrom({
      model: 'audit',
      chatProvider: provider(fetch),
      conversation: { turns: [] },
      options: {
        completionCheckMode: 'advisory',
        checkCompletion: async () => ({ status: 'verified', text: 'Host override.', replaceText: false }),
        onStreamEvent: (event) => { events.push(event) },
        onGeneratedTurn: (value) => { turn = value },
      },
    })

    expect(turn?.taskOutcome).toBe('verified')
    expect(events.filter(e => e.type === 'text-delta' || e.type === 'finish')).toEqual([
      { type: 'text-delta', text: 'Done.' },
      { type: 'finish' },
    ])
    expect(JSON.stringify(turn)).toContain('Done.')
    expect(JSON.stringify(turn)).not.toContain('Host override.')
  })
})

it('keeps one decision-step budget across a protocol switch', async () => {
  let model = 'chat-model'
  const requests: string[] = []
  const executed: string[] = []
  let generatedTurn: AssistantTurn | undefined
  const chatFetch: Fetch = async () => {
    requests.push('chat')
    return new Response('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"chat-call","type":"function","function":{"name":"inspect","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const responsesFetch: Fetch = async () => {
    requests.push('responses')
    return sse([
      { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc-response', call_id: 'response-call', name: 'inspect', arguments: '{}' } },
      { type: 'response.completed', response: { status: 'completed', output: [{ type: 'function_call', id: 'fc-response', call_id: 'response-call', name: 'inspect', arguments: '{}' }] } },
    ])
  }
  const chatProvider: GenerationProvider = {
    generation: currentModel => currentModel === 'chat-model'
      ? { protocol: 'chat-completions', model: chat({ model: currentModel, baseURL: 'https://chat.example.test/v1/', fetch: chatFetch }), config: { model: currentModel, baseURL: 'https://chat.example.test/v1/' } }
      : { protocol: 'responses', webSearch: false, model: responses({ model: currentModel, baseURL: 'https://responses.example.test/v1/', fetch: responsesFetch }), config: { model: currentModel, baseURL: 'https://responses.example.test/v1/' } },
  }
  const tool: Tool = defineTool({
    name: 'inspect',
    inputSchema: { type: 'object', properties: {} },
    execute: () => {
      executed.push(model)
      model = 'responses-model'
      return `result-${executed.length}`
    },
  })

  await streamFrom({
    model,
    chatProvider,
    conversation: { turns: [] },
    options: {
      maxSteps: 2,
      resolveStep: async () => ({ model, chatProvider, providerId: 'test', systemPrompt: '', tools: [tool] }),
      onGeneratedTurn: (turn) => { generatedTurn = turn },
    },
  })

  expect(requests).toEqual(['chat', 'responses'])
  expect(executed).toEqual(['chat-model', 'responses-model'])
  expect(generatedTurn?.rounds).toHaveLength(2)
  expect(generatedTurn?.stopReason).toEqual({ type: 'step-limit', maxSteps: 2, completedSteps: 2 })
})

it('rejects a non-positive decision-step budget before contacting a provider', async () => {
  const fetch = vi.fn<Fetch>()
  const chatProvider: GenerationProvider = {
    generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } }),
  }

  await expect(streamFrom({
    model: 'test',
    chatProvider,
    conversation: { turns: [] },
    options: { maxSteps: 0 },
  })).rejects.toThrow('maxSteps must be a positive safe integer')
  expect(fetch).not.toHaveBeenCalled()
})

it('folds DecisionBudget instructions into index-0 system message for strict Jinja chat templates', async () => {
  const seenMessageLists: Array<Array<{ role: string, content: unknown }>> = []
  let step = 0
  const fetch: Fetch = async (input) => {
    step += 1
    const parsed = JSON.parse((await bodyText(input)) || '{}') as { messages?: Array<{ role: string, content: unknown }> }
    if (Array.isArray(parsed.messages))
      seenMessageLists.push(parsed.messages)
    return sequentialToolResponse('chat-completions', step, 4)
  }
  const chatProvider: GenerationProvider = {
    generation: model => ({ protocol: 'chat-completions', model: chat({ model, baseURL: 'https://example.test/v1/', fetch }), config: { model, baseURL: 'https://example.test/v1/' } }),
  }
  await streamFrom({
    model: 'qwen3.5-9b',
    chatProvider,
    conversation: {
      turns: [
        { id: 'sys-1', type: 'system', authority: 'system', content: [{ type: 'text', text: 'You are Iru.' }] },
        { id: 'usr-1', type: 'user', content: [{ type: 'text', text: 'Open game' }] },
      ],
    },
    options: {
      tools: [defineTool({
        name: 'repeat',
        inputSchema: { type: 'object', properties: {} },
        execute: (_, execution) => {
          reportDecisionEvidence(execution, { blocker: 'not_found' })
          return 'failed'
        },
      })],
    },
  })

  // Step 4 triggers DecisionBudget replan; every request must keep role='system' strictly at index 0.
  expect(seenMessageLists.length).toBeGreaterThanOrEqual(4)
  for (const msgs of seenMessageLists) {
    const systemIndices = msgs.map((m, idx) => m.role === 'system' ? idx : -1).filter(idx => idx >= 0)
    expect(systemIndices).toEqual([0])
  }
  expect(String(seenMessageLists[3][0].content)).toContain('You are Iru.')
  expect(String(seenMessageLists[3][0].content)).toContain('Progress checkpoint')
})
