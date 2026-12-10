import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { CompletionStep, Message } from '@xsai/shared-chat'

import type { StreamEvent } from '../types/llm'

import { APICallError } from '@xsai/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { chatMessagesToTurns } from '../messages/chat-completions'
import { streamFrom } from './llm-service'
import { isRecoverableRequestError } from './recoverable-request'

const { streamTextMock } = vi.hoisted(() => ({
  streamTextMock: vi.fn(),
}))

vi.mock('@xsai/stream-text', () => ({
  streamText: streamTextMock,
}))

const provider: GenerationProvider = {
  generation: model => ({ protocol: 'chat-completions', config: { model, baseURL: 'https://example.com/' } }),
}

function rejection(status: number, body: string) {
  return new APICallError(`Remote sent ${status} response: ${body}`, { response: new Response(body, { status }), responseBody: body })
}

const initialMessages: Message[] = [
  { role: 'system', content: 'Prompt' },
  { role: 'user', content: [{ type: 'text', text: 'Look at my screen' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
]
const toolCall: Message = {
  role: 'assistant',
  content: '',
  tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'observe', arguments: '{}' } }],
}
const toolResult: Message = { role: 'tool', tool_call_id: 'call-1', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }] }
const toolStep: CompletionStep = { finishReason: 'tool-calls', toolCalls: [], toolResults: [] }

/** The first request runs one tool round, then the provider rejects the next request. */
function failAfterToolRound(error: APICallError) {
  return (options: { messages: Message[], model: string, prepareStep: (step: { input: Message[], model: string, stepNumber: number, steps: CompletionStep[] }) => Promise<unknown> }) => {
    const steps = (async () => {
      await options.prepareStep({ input: structuredClone(options.messages), model: options.model, stepNumber: 0, steps: [] })
      await options.prepareStep({ input: [...options.messages, toolCall, toolResult], model: options.model, stepNumber: 1, steps: [toolStep] })
      throw error
    })()
    return { steps, messages: steps.then(() => []), usage: Promise.resolve(undefined), totalUsage: Promise.resolve(undefined) }
  }
}

function answer(requests: Message[][], text: string) {
  return (options: { messages: Message[], model: string, prepareStep: (step: { input: Message[], model: string, stepNumber: number, steps: CompletionStep[] }) => Promise<{ input?: Message[] }> }) => {
    const steps = (async () => {
      const prepared = await options.prepareStep({ input: structuredClone(options.messages), model: options.model, stepNumber: 0, steps: [] })
      requests.push(prepared.input ?? options.messages)
      return [{ finishReason: 'stop', toolCalls: [], toolResults: [] } satisfies CompletionStep]
    })()
    return {
      steps,
      messages: steps.then(() => [...options.messages, { role: 'assistant' as const, content: text }]),
      usage: Promise.resolve(undefined),
      totalUsage: Promise.resolve(undefined),
    }
  }
}

function run(events: StreamEvent[], onGeneratedTurn = vi.fn()) {
  return streamFrom({
    model: 'model-a',
    chatProvider: provider,
    conversation: { turns: chatMessagesToTurns(initialMessages) },
    options: {
      resolveStep: async () => ({ model: 'model-a', chatProvider: provider, providerId: 'live', systemPrompt: 'Prompt' }),
      onStreamEvent: async (event) => { events.push(event) },
      onGeneratedTurn,
    },
  })
}

describe('isRecoverableRequestError', () => {
  it('recovers only from a request that was too large, by status', () => {
    expect(isRecoverableRequestError(rejection(413, '{"message":"Payload Too Large"}'))).toBe(true)
    // The body of a 400 can name the context or an image. The status still says nothing about size, so it is not read.
    expect(isRecoverableRequestError(rejection(400, '{"error":{"message":"This model\'s maximum context length is 128000 tokens."}}'))).toBe(false)
  })

  it('does not recover when the account, the service, or the network failed', () => {
    expect(isRecoverableRequestError(rejection(401, '{}'))).toBe(false)
    expect(isRecoverableRequestError(rejection(402, '{"message":"Insufficient flux"}'))).toBe(false)
    expect(isRecoverableRequestError(rejection(429, '{}'))).toBe(false)
    expect(isRecoverableRequestError(rejection(503, '{}'))).toBe(false)
    expect(isRecoverableRequestError(rejection(400, '{"error":{"message":"This model is not available in your region."}}'))).toBe(false)
    expect(isRecoverableRequestError(new TypeError('Failed to fetch'))).toBe(false)
  })
})

describe('a rejected request in the agent loop', () => {
  beforeEach(() => {
    streamTextMock.mockReset()
  })

  it('goes back to the model as an observation, without images, and the same turn goes on', async () => {
    const requests: Message[][] = []
    const events: StreamEvent[] = []
    const onGeneratedTurn = vi.fn()
    streamTextMock
      .mockImplementationOnce(failAfterToolRound(rejection(413, '{"error":"PAYLOAD_TOO_LARGE","message":"Payload Too Large"}')))
      .mockImplementationOnce(answer(requests, 'The screenshot was too large, so I read the page text instead.'))

    await run(events, onGeneratedTurn)

    expect(streamTextMock).toHaveBeenCalledTimes(2)
    expect(events.some(event => event.type === 'error')).toBe(false)
    const continued = JSON.stringify(requests[0])
    expect(continued).not.toContain('data:image')
    expect(continued).toContain('rejected your last request with HTTP 413')
    expect(continued).toContain('call-1')
    // The finished tool round and the reply after the observation are one turn.
    expect(onGeneratedTurn).toHaveBeenCalledTimes(1)
    expect(onGeneratedTurn.mock.calls[0][0].rounds).toHaveLength(2)
  })

  it('fails the turn when the continued request is rejected too', async () => {
    streamTextMock
      .mockImplementationOnce(failAfterToolRound(rejection(413, '{}')))
      .mockImplementationOnce(failAfterToolRound(rejection(413, '{}')))

    await expect(run([])).rejects.toBeInstanceOf(APICallError)
    expect(streamTextMock).toHaveBeenCalledTimes(2)
  })

  it('fails the turn at once for an error that a smaller request cannot fix', async () => {
    streamTextMock.mockImplementationOnce(failAfterToolRound(rejection(401, '{"message":"Unauthorized"}')))

    await expect(run([])).rejects.toBeInstanceOf(APICallError)
    expect(streamTextMock).toHaveBeenCalledTimes(1)
  })
})
