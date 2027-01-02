import type { GenerationProvider } from '@proj-airi/provider-inference'
import type { Fetch } from '@xsai/shared'

import type { AssistantTurn } from '../messages/types'

import { tool } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { messages } from '@xsai/text-messages'
import { expect, it } from 'vitest'

import { readTurns } from '../messages/turns'
import { streamFrom } from './llm-service'

type WireBlock = Record<string, unknown>

function sse(events: { type: string }[]) {
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
}

/** Streams each block whole, as the Messages API does for server tool blocks. */
function streamed(blocks: WireBlock[]) {
  return [
    { type: 'message_start', message: { id: 'msg-1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
    ...blocks.flatMap((content_block, index) => [
      { type: 'content_block_start', index, content_block },
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

const search: WireBlock = { type: 'server_tool_use', id: 'srvtoolu-1', name: 'web_search', input: { query: 'weather' } }
const results: WireBlock = {
  type: 'web_search_tool_result',
  tool_use_id: 'srvtoolu-1',
  content: [{ type: 'web_search_result', url: 'https://weather.example/report', title: 'Weather report', encrypted_content: 'opaque', page_age: null }],
}
const answer: WireBlock = {
  type: 'text',
  text: 'Sunny.',
  citations: [{ type: 'web_search_result_location', url: 'https://weather.example/report', title: 'Weather report', cited_text: 'Sunny all day', encrypted_index: 'opaque' }],
}

it('declares the hosted search tool on Messages, keeps its citations, and replays its blocks unchanged', async () => {
  const requests: { messages: { role: string, content: WireBlock[] | string }[], tools?: unknown[] }[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(streamed([search, results, answer]))
  }
  const hostedTool = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 }
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'messages',
      webSearch: hostedTool,
      model: messages({ model, baseURL: 'https://example.test/v1/', fetch }),
      config: { model, baseURL: 'https://example.test/v1/' },
    }),
  }

  let generatedTurn: AssistantTurn | undefined
  const user = readTurns([{ id: 'user', role: 'user', segments: [{ type: 'text', text: 'Weather?' }] }])
  await streamFrom({
    model: 'claude-test',
    chatProvider,
    conversation: { turns: user },
    options: {
      maxTokens: 1024,
      onGeneratedTurn: (turn) => {
        generatedTurn = turn
      },
    },
  })

  expect(requests[0].tools).toEqual([hostedTool])
  if (!generatedTurn)
    throw new Error('Expected a settled generated turn')
  expect(generatedTurn.rounds.at(-1)?.content).toContainEqual(expect.objectContaining({
    type: 'text',
    text: 'Sunny.',
    citations: [{ url: 'https://weather.example/report', title: 'Weather report', startIndex: 0, endIndex: 6 }],
  }))

  await streamFrom({ model: 'claude-test', chatProvider, conversation: { turns: [...user, structuredClone(generatedTurn)] }, options: { maxTokens: 1024 } })
  const replayed = requests[1].messages.find(message => message.role === 'assistant')?.content
  expect(replayed).toEqual(expect.arrayContaining([search, results, expect.objectContaining({ type: 'text', text: 'Sunny.' })]))
})

it('searches on Chat Completions only where provider tools are allowed', async () => {
  const urls: string[] = []
  const fetch: Fetch = async (request) => {
    urls.push(request.url)
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'chat-completions',
      model: chat({ model, baseURL: 'https://plain.example.test/v1/', fetch }),
      searchModel: chat({ model, baseURL: 'https://search.example.test/v1/', fetch }),
      config: { model, baseURL: 'https://plain.example.test/v1/' },
    }),
  }
  const conversation = { turns: readTurns([{ id: 'user', role: 'user', segments: [{ type: 'text', text: 'Hi' }] }]) }

  await streamFrom({ model: 'qwen-test', chatProvider, conversation })
  await streamFrom({ model: 'qwen-test', chatProvider, conversation, options: { providerTools: false } })
  await streamFrom({ model: 'qwen-test', chatProvider, conversation, options: { supportsTools: false } })

  expect(urls.map(url => new URL(url).host)).toEqual(['search.example.test', 'plain.example.test', 'plain.example.test'])
})

it('lets a named hosted tool replace a local tool of the same name, because tool names must be unique', async () => {
  const requests: { tools?: { name?: string, type?: string }[] }[] = []
  const fetch: Fetch = async (request) => {
    requests.push(JSON.parse(await request.text()))
    return sse(streamed([{ type: 'text', text: 'ok' }]))
  }
  const hostedTool = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 }
  const chatProvider: GenerationProvider = {
    generation: model => ({
      protocol: 'messages',
      webSearch: hostedTool,
      model: messages({ model, baseURL: 'https://example.test/v1/', fetch }),
      config: { model, baseURL: 'https://example.test/v1/' },
    }),
  }
  const execute = async () => 'ok'
  await streamFrom({
    model: 'claude-test',
    chatProvider,
    conversation: { turns: readTurns([{ id: 'user', role: 'user', segments: [{ type: 'text', text: 'Hi' }] }]) },
    options: {
      maxTokens: 1024,
      tools: [
        tool({ name: 'web_search', description: 'Local search', inputSchema: { type: 'object', properties: {} }, execute }),
        tool({ name: 'weather', description: 'Local weather', inputSchema: { type: 'object', properties: {} }, execute }),
      ],
    },
  })

  expect(requests[0].tools?.map(entry => entry.name)).toEqual(['web_search', 'weather'])
  expect(requests[0].tools?.[0]).toEqual(hostedTool)
})
