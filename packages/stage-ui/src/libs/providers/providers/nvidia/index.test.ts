import type { IncomingMessage } from 'node:http'

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'

import { streamFrom } from '@proj-airi/core-agent'
import { getGenerationProvider } from '@proj-airi/provider-inference'
import { tool } from '@xsai/text'
import { afterEach, describe, expect, it } from 'vitest'

import { providerNvidia } from './index'

const model = 'stepfun-ai/step-5-preview'
const cleanups: Array<() => Promise<void>> = []

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  let body = ''
  request.setEncoding('utf8')
  for await (const chunk of request) {
    if (typeof chunk !== 'string')
      throw new Error('Expected a UTF-8 request.')
    body += chunk
  }
  return JSON.parse(body) as unknown
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

describe('nVIDIA NIM Step 5 Preview', () => {
  // https://docs.api.nvidia.com/nim/reference/stepfun-ai-step-5-preview-infer
  it('does not offer an unsupported thinking switch for Step 5 Preview', () => {
    expect(providerNvidia.capabilities?.chat?.reasoning?.of(model).choices).toEqual([])
    expect(providerNvidia.capabilities?.chat?.reasoning?.of('another-model').choices).toEqual(['disabled', 'enabled'])
  })

  it('streams a memory tool round and preserves model reasoning on the continuation', async () => {
    const requests: unknown[] = []
    const server = createServer((request, response) => {
      void bodyOf(request).then((body) => {
        requests.push(body)
        expect(request.url).toBe('/v1/chat/completions')
        expect(request.headers.authorization).toBe('Bearer example-nim-token')
        const delta = requests.length === 1
          ? { reasoning_content: 'Consult the saved preference.', tool_calls: [{ index: 0, id: 'recall-1', type: 'function', function: { name: 'recall_memory', arguments: '{}' } }] }
          : { content: 'The saved preference is jasmine tea.' }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: requests.length === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
      }).catch(() => {
        response.writeHead(500)
        response.end('Fixture request failed.')
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    cleanups.push(() => new Promise<void>((resolve, reject) => {
      server.closeAllConnections()
      server.close(error => error ? reject(error) : resolve())
    }))
    const address = server.address()
    if (!address || typeof address === 'string')
      throw new Error('Expected a local fixture port.')
    const provider = getGenerationProvider(await providerNvidia.createProvider({ apiKey: 'example-nim-token', baseUrl: `http://127.0.0.1:${address.port}/v1/` }))
    if (!provider)
      throw new Error('NVIDIA NIM must expose generation.')
    let output = ''
    let toolCalls = 0
    await streamFrom({
      model,
      chatProvider: { generation: id => provider.generation(id, { reasoning: 'disabled' }) },
      conversation: { turns: [{ type: 'user', id: 'question', content: [{ type: 'text', text: 'What tea do I prefer?' }] }] },
      options: {
        tools: [tool({
          name: 'recall_memory',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute: () => {
            toolCalls++
            return JSON.stringify({ content: 'Jasmine tea.', evidence: 'The owner stated this preference.' })
          },
        })],
        onStreamEvent(event) {
          if (event.type === 'text-delta')
            output += event.text
        },
      },
    })
    expect(toolCalls).toBe(1)
    expect(output).toContain('jasmine tea')
    expect(requests).toHaveLength(2)
    expect(requests[0]).not.toHaveProperty('chat_template_kwargs')
    expect(requests[1]).toMatchObject({ model, messages: expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', reasoning_content: 'Consult the saved preference.' }),
      expect.objectContaining({ role: 'tool', tool_call_id: 'recall-1' }),
    ]) })
    expect(Buffer.byteLength(JSON.stringify(requests))).toBeLessThan(16_384)
  })
})
