import type { GenerationProvider } from './types'

import { collect, streamText } from '@xsai/text'
import { responses } from '@xsai/text-responses'
import { describe, expect, it } from 'vitest'

import { ProviderValidationCheck } from './types'
import { createOpenAICompatibleValidators } from './validators/openai-compatible'

function stream(events: unknown[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

async function settle(events: unknown[]) {
  const model = responses({
    baseURL: 'https://provider.test/v1/',
    model: 'test',
    fetch: async () => stream(events),
  })
  return await Promise.allSettled([collect(streamText(model, { input: 'hello' }))])
}

describe('xsAI Responses terminal lifecycle', () => {
  it('rejects an SSE stream that ends before a terminal event', async () => {
    const results = await settle([{ type: 'response.output_text.delta', delta: 'partial' }])
    expect(results.map(result => result.status)).toEqual(['rejected'])
  })

  it('rejects a provider failure delivered inside a successful HTTP response', async () => {
    const results = await settle([{
      type: 'response.failed',
      response: { status: 'failed', output: [], error: { message: 'Provider failed' } },
    }])
    expect(results.map(result => result.status)).toEqual(['rejected'])
  })

  it('awaits asynchronous event consumers before finalizing', async () => {
    let consumed = false
    const model = responses({
      baseURL: 'https://provider.test/v1/',
      model: 'test',
      fetch: async () => stream([
        { type: 'response.output_text.delta', delta: 'hello', output_index: 0, content_index: 0 },
        { type: 'response.completed', response: { status: 'completed', output: [], usage: null } },
      ]),
    })
    for await (const event of streamText(model, { input: 'hello' })) {
      if (event.type === 'text.delta') {
        await new Promise(resolve => setTimeout(resolve, 10))
        consumed = true
      }
    }
    expect(consumed).toBe(true)
  })
})

it('maps OpenAI reasoning_text deltas to the shared reasoning event', async () => {
  const events: string[] = []
  const model = responses({
    baseURL: 'https://provider.test/v1/',
    model: 'test',
    fetch: async () => stream([
      { type: 'response.reasoning_text.delta', delta: 'thinking', output_index: 0 },
      { type: 'response.completed', response: { status: 'completed', output: [], usage: null } },
    ]),
  })
  for await (const event of streamText(model, { input: 'hello' })) {
    if (event.type === 'reasoning.delta')
      events.push(event.delta)
  }
  expect(events).toEqual(['thinking'])
})

it('validates Responses through its own endpoint and rejects HTTP 400', async () => {
  const context = { t: (key: string) => key }
  const validators = createOpenAICompatibleValidators({ checks: [ProviderValidationCheck.ChatCompletions] })
  const validator = await validators!.validateProvider![0](context)
  let rejectRequest = false
  const provider: GenerationProvider = {
    generation: model => ({
      protocol: 'responses',
      webSearch: false,
      model: responses({
        model,
        baseURL: 'https://provider.test/v1/',
        fetch: async (request: Request) => {
          expect(request.url).toBe('https://provider.test/v1/responses')
          return rejectRequest
            ? new Response('Unsupported API', { status: 400 })
            : stream([{ type: 'response.completed', response: { status: 'completed', output: [], usage: null } }])
        },
      }),
      config: {
        model,
        baseURL: 'https://provider.test/v1/',
      },
    }),
  }
  const extra = { listModels: async () => [{ id: 'test', name: 'Test', provider: 'test' }] }
  expect((await validator.validator({}, provider, extra, context)).valid).toBe(true)
  rejectRequest = true
  expect((await validator.validator({}, provider, extra, context)).valid).toBe(false)
})
