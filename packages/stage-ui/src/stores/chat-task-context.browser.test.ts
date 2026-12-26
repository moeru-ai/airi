import type { GenerationProvider } from '@proj-airi/provider-inference'

import en from '@proj-airi/i18n/locales/en'

import { estimateContextTokenUsage, resolveContextTokenBudget } from '@proj-airi/core-agent'
import { seedCachedCharacters, seedDeviceSetting, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { chat as chatModel } from '@xsai/text-chat'
import { responses } from '@xsai/text-responses'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { chatSessionsRepo } from '../database/repos/chat-sessions.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { memoryIndexBudget, SEARCH_MEMORY_TOOL_NAME } from '../libs/memory-index'
import { FORGET_MEMORY_TOOL_NAME, READ_MEMORY_HISTORY_TOOL_NAME, READ_MEMORY_TOOL_NAME, WRITE_MEMORY_TOOL_NAME } from '../tools/memory'
import { useLLM } from './ai/chat-llm/llm'
import { useLlmToolsStore } from './ai/chat-llm/tools'
import { useChatStore } from './chat'
import { useChatSessionStore } from './chat/session-store'
import { useMemoryStore } from './memory'
import { useMemoryErasureStore } from './memory-erasure'
import { useModsServerChannelStore } from './mods/api/channel-server'
import { useConsciousnessStore } from './modules/consciousness'

interface FixtureMessage {
  role: string
  content?: unknown
  tool_call_id?: string
}

interface FixtureRequest {
  messages: FixtureMessage[]
  model?: string
  tools?: Array<{ type?: string, function?: { name?: string } }>
}

interface FixtureResponseItem {
  type: string
  id?: string
  role?: string
  name?: string
  arguments?: string
  call_id?: string
  content?: unknown
  output?: unknown
}

interface FixtureResponseRequest {
  input: FixtureResponseItem[]
  model: string
  previous_response_id?: string
  store?: boolean
  tools?: Array<{ name?: string, type: string }>
}

const piniaCleanups = new Set<() => void>()
const fixtureSessions = new Map<string, () => Promise<void>>()

function fixtureCompletion(content: string) {
  return { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
}

function fixtureToolCall(id: string, name = 'fixture_read_note', input: object = {}) {
  return { choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] },
    finish_reason: 'tool_calls',
  }] }
}

function responsesFixture(route: string, respond: (step: number) => { text?: string, output: object[] }) {
  const requests: FixtureResponseRequest[] = []
  const endpoint = `https://${route}.compact-fixture.invalid/v1/` as const
  const provider: GenerationProvider = { generation: model => ({ protocol: 'responses', webSearch: false, config: { model, baseURL: endpoint }, model: responses({
    model,
    baseURL: endpoint,
    fetch: async (request: Request) => {
      expect(request.url).toBe(`${endpoint}responses`)
      requests.push(JSON.parse(await request.text()))
      const { text, output } = respond(requests.length)
      const events = [
        ...(text ? [{ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }] : []),
        ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
        { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
    },
  }) }) }
  return { provider, requests }
}

function responsesAnswer(text: string, id: string) {
  return { text, output: [{ type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text, annotations: [] }] }] }
}

function latestOwnerText(request: FixtureRequest) {
  return JSON.stringify(request.messages.findLast(message => message.role === 'user')?.content)
}

async function mountChat(options: { sessionId?: string, inheritModel?: boolean, respond?: (request: FixtureRequest, signal?: AbortSignal | null) => Promise<unknown> } = {}) {
  const modules = {
    consciousness: { provider: 'openai', model: 'fixture-model' },
    vision: { provider: '', model: '' },
    speech: { provider: '', model: '', voice_id: '' },
  }
  const cardModules = options.inheritModel ? { ...modules, consciousness: { provider: '', model: '' } } : modules
  seedCachedCharacters([['default', { name: 'Fixture', version: '1.0', extensions: { airi: { agents: {}, modules: cardModules, contextWindow: -1 } } }]])
  seedProfileSetting('card.legacy-module-defaults', modules)
  // The desktop has already selected a character before it initializes its chat index.
  seedProfileSetting('card.active-id', 'default')
  // Do not connect the fixture renderer to any running AIRI host or external mod service.
  seedDeviceSetting('connection.websocket-url', 'ws://127.0.0.1:0/')
  const pinia = createPinia()
  const mounted = await render(defineComponent({
    setup() {
      useChatStore()
      return () => h('div')
    },
  }), { global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] } })
  const chat = useChatStore(pinia)
  const sessions = useChatSessionStore(pinia)
  const consciousness = useConsciousnessStore(pinia)
  const requests: FixtureRequest[] = []
  const provider: GenerationProvider = { generation: model => ({ protocol: 'chat-completions', config: { model, baseURL: 'https://compact-fixture.invalid/v1/' }, model: chatModel({
    model,
    baseURL: 'https://compact-fixture.invalid/v1/',
    fetch: async (request: Request) => {
      const body = JSON.parse(await request.text()) as FixtureRequest
      requests.push(body)
      const chunk = options.respond ? await options.respond(body, request.signal) : fixtureCompletion('fixture complete')
      if (chunk instanceof Response)
        return chunk
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    },
  }) }) }
  consciousness.activeProvider = 'openai'
  consciousness.activeModel = 'fixture-model'
  vi.spyOn(consciousness, 'getModelsForProvider').mockResolvedValue([])
  const providerSpy = vi.spyOn(consciousness, 'getChatProviderInstance').mockResolvedValue(provider)
  function dispose() {
    if (!piniaCleanups.delete(dispose))
      return
    chat.dispose()
    useModsServerChannelStore(pinia).dispose()
    mounted.unmount()
    disposePinia(pinia)
  }
  piniaCleanups.add(dispose)
  await sessions.initialize()
  const sessionId = options.sessionId ?? await sessions.createSession(sessions.sessionMetas[sessions.activeSessionId]?.characterId ?? 'default')
  if (!options.sessionId || fixtureSessions.has(sessionId))
    fixtureSessions.set(sessionId, () => sessions.deleteSessions([sessionId], { leaveEmpty: true }))
  if (options.sessionId) {
    expect(sessions.activeSessionId).toBe(sessionId)
    expect(await sessions.loadSession(sessionId)).toBe(true)
  }
  return { chat, sessionId, sessions, pinia, requests, provider, providerSpy, dispose }
}

function registerNoteReader(pinia: ReturnType<typeof createPinia>, read: () => Promise<string>) {
  const execute = vi.fn(read)
  useLlmToolsStore(pinia).addTools({
    id: 'fixture-read-note',
    name: 'fixture_read_note',
    description: 'Reads a synthetic note.',
    inputSchema: { schema: { type: 'object', properties: {} } },
    requiresExplicitSelection: true,
    execute,
  })
  return execute
}

afterEach(async () => {
  vi.restoreAllMocks()
  // Delete the session and its IndexedDB marker before clearing the fixture sidecar.
  try {
    for (const [sessionId, deleteSession] of fixtureSessions) {
      await deleteSession()
      expect(await chatSessionsRepo.getTaskScope(sessionId)).toBeNull()
    }
  }
  finally {
    fixtureSessions.clear()
    for (const dispose of piniaCleanups)
      dispose()
    localStorage.clear()
  }
})

it('preserves unscoped history and exact receipts with task context left at its default', async () => {
  const first = 'unscoped-build-5bb0'
  const second = 'unscoped-review-273e'
  const receipt = 'verified-synthetic-note-9370'
  const callId = 'fixture-unscoped-read'
  let issued = false
  const { chat, sessionId, sessions, pinia, requests } = await mountChat({ respond: async (body) => {
    if (!issued && latestOwnerText(body)?.includes(first)) {
      issued = true
      return fixtureToolCall(callId)
    }
    return fixtureCompletion('Fixture checked.')
  } })
  const execute = registerNoteReader(pinia, async () => receipt)
  await chat.send({ sessionId, text: first, tools: [{ name: 'fixture_read_note' }] })
  await chat.send({ sessionId, text: second })

  expect(requests).toHaveLength(3)
  expect(execute).toHaveBeenCalledTimes(1)
  const last = requests.at(-1)!
  const tool = last.messages.find(message => message.role === 'tool' && message.tool_call_id === callId)
  expect(JSON.stringify(tool?.content)).toContain(receipt)
  const projection = JSON.stringify(last.messages)
  expect(projection).toContain(first)
  expect(projection).toContain(second)
  expect(sessions.getSessionMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(2)
})

it('sends the corrected memory index on the tool follow-up and reads the new body on the next turn', async () => {
  const replies: object[] = []
  const { chat, sessionId, sessions, pinia, requests } = await mountChat({
    respond: async () => replies.shift() ?? fixtureCompletion('Done.'),
  })
  const memory = useMemoryStore(pinia)
  await memory.ready()
  const original = { description: 'Drawing due Saturday.', body: 'Deliver the drawing on Saturday.' }
  const updated = { description: 'Drawing due Monday.', body: 'Deliver the drawing on Monday.' }
  const { id } = (await memory.write(original, 'default'))!
  const other = (await memory.write({ description: 'Drawing due Wednesday.', body: 'Another deadline.' }, 'other'))!
  const system = (request: FixtureRequest) => JSON.stringify(request.messages.filter(message => message.role === 'system'))
  const receipt = (request: FixtureRequest, callId: string) => JSON.stringify(request.messages.find(message => message.tool_call_id === callId)?.content)
  try {
    replies.push(fixtureToolCall('first-read', READ_MEMORY_TOOL_NAME, { ids: [id] }))
    await chat.send({ sessionId, text: 'Check the original deadline.' })
    expect(requests).toHaveLength(2)
    expect(system(requests[0]!)).toContain(`${id}: ${original.description}`)
    expect(receipt(requests[1]!, 'first-read')).toContain(original.body)

    replies.push(fixtureToolCall('correction', WRITE_MEMORY_TOOL_NAME, { entries: [{ id, ...updated }] }))
    await chat.send({ sessionId, text: 'Move the drawing deadline to Monday.' })
    expect(requests).toHaveLength(4)
    expect(receipt(requests[3]!, 'correction')).toContain(id)
    expect(receipt(requests[3]!, 'first-read')).toContain(original.body)

    replies.push(fixtureToolCall('next-read', READ_MEMORY_TOOL_NAME, { ids: [id] }))
    await chat.send({ sessionId, text: 'Check the new deadline.' })
    expect(requests).toHaveLength(6)
    expect(receipt(requests[5]!, 'next-read')).toContain(updated.body)
    for (const request of requests.slice(3)) {
      expect(system(request)).toContain(`${id}: ${updated.description}`)
      expect(system(request)).not.toContain(original.description)
      expect(system(request)).not.toContain(other.description)
    }

    const fresh = await sessions.createSession('default')
    fixtureSessions.set(fresh, () => sessions.deleteSessions([fresh], { leaveEmpty: true }))
    await chat.send({ sessionId: fresh, text: 'New chat.' })
    expect(system(requests.at(-1)!)).toContain(`${id}: ${updated.description}`)
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain(original.body)
    expect(requests.at(-1)!.tools?.some(tool => tool.function?.name === READ_MEMORY_HISTORY_TOOL_NAME)).toBe(false)
    replies.push(fixtureToolCall('history', READ_MEMORY_HISTORY_TOOL_NAME, { id, revision: 1 }))
    await chat.send({ sessionId: fresh, text: 'What was the deadline before?' })
    expect(receipt(requests.at(-1)!, 'history')).toContain(original.body)
    memory.enabled = false
    await chat.send({ sessionId: fresh, text: 'Memory is off.' })
    expect(system(requests.at(-1)!)).not.toContain(updated.description)
    expect(requests.at(-1)!.tools?.some(tool => tool.function?.name === READ_MEMORY_TOOL_NAME)).toBe(false)
  }
  finally {
    await memory.removeEntries([id, other.id])
  }
})

it.each([10, 100, 1000])('bounds the actual prompt and retrieves the oldest of %i entries', async (count) => {
  const replies: object[] = []
  const { chat, sessionId, pinia, requests } = await mountChat({
    respond: async () => replies.shift() ?? fixtureCompletion('Done.'),
  })
  const memory = useMemoryStore(pinia)
  const ids = await memory.addEntries(Array.from({ length: count }, (_, i) => ({
    persona: 'default',
    description: `Reading list item ${i}.`,
    body: `Detailed note ${i}.`,
  })))
  try {
    replies.push(fixtureToolCall('lookup', SEARCH_MEMORY_TOOL_NAME, { query: 'Detailed note 0.', afterId: null }))
    await chat.send({ sessionId, text: 'Find the oldest one.' })
    const [first, followup] = requests
    const system = first.messages.filter(message => message.role === 'system')
    const history = first.messages.filter(message => message.role !== 'system')
    const index = memory.indexFor('default', 'Find the oldest one.')
    const bytes = (value: string) => new TextEncoder().encode(value).byteLength
    const requestBytes = bytes(JSON.stringify(first))
    const toolBytes = bytes(JSON.stringify(first.tools))
    const historyBytes = bytes(JSON.stringify(history))
    const indexBytes = bytes(index)
    expect(indexBytes).toBeLessThanOrEqual(memoryIndexBudget())
    expect(JSON.stringify(system)).toContain(JSON.stringify(index).slice(1, -1))
    expect(requestBytes).toBeGreaterThan(toolBytes + historyBytes + indexBytes)
    const contextWindowTokens = 128000
    const { outputReserveTokens } = resolveContextTokenBudget({ contextWindowTokens })
    const estimate = estimateContextTokenUsage(first, { model: 'fixture-model', providerId: 'fixture', contextWindowTokens, outputReserveTokens })
    expect(estimate.inputTokens + outputReserveTokens).toBeLessThanOrEqual(contextWindowTokens)
    if (count === 1000)
      expect(index).not.toContain(ids[0])
    expect(JSON.stringify(followup.messages.find(message => message.tool_call_id === 'lookup'))).toContain(ids[0])
  }
  finally {
    await memoryRepo.clear()
  }
})

it('binds a clarified correction to both turns and refuses to recreate a paused topic', async () => {
  const replies: object[] = [fixtureCompletion('图纸还是预算？')]
  const { chat, sessionId, sessions, pinia } = await mountChat({
    respond: async () => replies.shift() ?? fixtureCompletion('Done.'),
  })
  const memory = useMemoryStore(pinia)
  await memory.ready()
  const drawing = (await memory.write({ description: '图纸交期 Drawing deadline', body: '图纸周六交' }, 'default'))!
  const budget = (await memory.write({ description: '预算交期 Budget deadline', body: '预算周六交' }, 'default'))!
  try {
    await chat.send({ sessionId, text: '改到下周一' })
    const change = { description: drawing.description, body: '图纸下周一交' }
    replies.push(fixtureToolCall('clarified', WRITE_MEMORY_TOOL_NAME, { entries: [{ id: drawing.id, ...change }] }))
    await chat.send({ sessionId, text: '只改图纸' })
    const users = sessions.getSessionMessages(sessionId).filter(message => message.role === 'user')
    expect(memory.read(drawing.id, 'default')).toMatchObject({
      ...change,
      requestSource: { sessionId, messageId: users[0].id },
      source: { sessionId, messageId: users[1].id },
      history: [{ body: drawing.body }],
    })
    expect(memory.read(budget.id, 'default')?.body).toBe(budget.body)
    await memory.setDisabled(drawing.id, true)
    replies.push(fixtureToolCall('duplicate', WRITE_MEMORY_TOOL_NAME, { entries: [{ id: null, ...change }] }))
    await chat.send({ sessionId, text: 'Remember, move the drawing deadline to Monday.' })
    expect(memory.entries.map(entry => entry.id)).toEqual([budget.id])
  }
  finally {
    await memoryRepo.clear()
  }
})

it('discards a reply when the owner switches memory off during generation', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { chat, sessionId, sessions, pinia } = await mountChat({
    respond: async () => {
      entered.resolve()
      await release.promise
      return fixtureCompletion('Discard this outdated answer.')
    },
  })
  const memory = useMemoryStore(pinia)
  await memory.ready()
  const sending = chat.send({ sessionId, text: 'Check the schedule.' }).catch(error => expect(error).toMatchObject({ name: 'AbortError' }))
  try {
    await entered.promise
    memory.enabled = false
    release.resolve()
    await sending
    expect(JSON.stringify(sessions.getSessionMessages(sessionId))).not.toContain('Discard this outdated answer.')
  }
  finally {
    release.resolve()
    memory.enabled = true
  }
})

it.each(['Do not forget the budget.', 'Forget the drawing.', 'Check the budget.'])('refuses a proposed pause without permission for the budget in %s', async (text) => {
  const replies: object[] = []
  const { chat, sessionId, pinia } = await mountChat({
    respond: async () => replies.shift() ?? fixtureCompletion('Done.'),
  })
  const memory = useMemoryStore(pinia)
  const cost = (await memory.write({ description: 'Budget', body: 'Budget 5000' }, 'default'))!
  try {
    replies.push(fixtureToolCall('pause-budget', FORGET_MEMORY_TOOL_NAME, { id: cost.id }))
    await chat.send({ sessionId, text })
    expect(memory.read(cost.id, 'default')?.body).toBe(cost.body)
  }
  finally {
    await memory.remove(cost)
  }
})

it('stops a continuation built before the forget tool paused its source', async () => {
  const replies: object[] = []
  const { chat, sessionId, pinia, requests } = await mountChat({
    respond: async () => replies.shift() ?? fixtureCompletion('Done.'),
  })
  const memory = useMemoryStore(pinia)
  const cost = (await memory.write({ description: 'Drawing budget', body: 'Budget 5000' }, 'default'))!
  try {
    replies.push(fixtureToolCall('pause-budget', FORGET_MEMORY_TOOL_NAME, { id: cost.id }))
    await chat.send({ sessionId, text: 'Forget the budget.' }).catch((error) => {
      expect(error).toMatchObject({ name: 'AbortError' })
    })
    expect(requests).toHaveLength(1)
    expect(memory.read(cost.id, 'default')).toBeUndefined()
    await chat.send({ sessionId, text: 'What is still on the list?' })
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain('Drawing budget')
  }
  finally {
    await memory.removeEntries([cost.id])
  }
})

it('keeps a paused search query and its receipt out of the next model request', async () => {
  const replies: object[] = [fixtureToolCall('budget-search', SEARCH_MEMORY_TOOL_NAME, { query: 'budget 5000', afterId: null })]
  const { chat, sessionId, requests, pinia } = await mountChat({ respond: async () => replies.shift() ?? fixtureCompletion('Done.') })
  const memory = useMemoryStore(pinia)
  await memory.ready()
  const cost = (await memory.write({ description: 'Drawing budget', body: 'budget 5000' }, 'default'))!
  try {
    await chat.send({ sessionId, text: 'Look up the cost.' })
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('budget 5000')
    await memory.setDisabled(cost.id, true)
    await chat.send({ sessionId, text: 'Continue the plan.' })
    const sent = JSON.stringify(requests.at(-1)!.messages)
    expect(sent).toContain('Continue the plan.')
    expect(sent).not.toMatch(/5000|Drawing budget/u)
  }
  finally {
    await memoryRepo.clear()
  }
})

it('continues the same task with masked evidence while retaining the original turn locally', async () => {
  const { chat, sessionId, requests, sessions, pinia } = await mountChat()
  const memory = useMemoryStore(pinia)
  await memory.ready()
  await chat.enableTaskContexts()
  await chat.createTaskContext('Plan the drawing')
  await chat.send({ sessionId, text: 'Due Saturday, budget 5000.' })
  const messages = () => sessions.getSessionMessages(sessionId)
  const messageId = messages().findLast(message => message.role === 'user')!.id!
  const cost = (await memory.write({ description: 'Drawing budget', body: 'budget 5000' }, 'default', { sessionId, messageId, quote: 'budget 5000' }))!
  try {
    await memory.setDisabled(cost.id, true)
    await chat.send({ sessionId, text: 'When is it due?' })
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('Due Saturday')
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain('5000')
    expect(JSON.stringify(messages())).toContain('5000')
  }
  finally {
    await memoryRepo.clear()
  }
})

it('masks a paused fragment on the wire and removes only the selected fact from a mixed turn', async () => {
  const { chat, sessionId, sessions, pinia, requests } = await mountChat()
  const memory = useMemoryStore(pinia)
  const erasure = useMemoryErasureStore(pinia)
  await memory.ready()
  await chat.send({ sessionId, text: 'Drawing due Saturday, budget 5000.' })
  const messages = () => sessions.getSessionMessages(sessionId)
  const index = messages().findIndex(message => message.role === 'user')
  const messageId = messages()[index].id!
  const cost = (await memory.write({ body: 'budget 5000', description: 'Drawing budget' }, 'default', { sessionId, messageId, quote: 'budget 5000' }))!
  expect(await memory.setDisabled(cost.id, true)).toBe(true)
  await chat.send({ sessionId, text: 'When is it due?' })
  expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain('5000')
  expect(JSON.stringify(requests.at(-1)!.messages)).toContain('Drawing due Saturday')
  expect(JSON.stringify(messages())).toContain('5000')
  await expect(chat.retry({ sessionId, index })).rejects.toMatchObject({ name: 'AbortError' })
  expect(await memory.setDisabled(cost.id, false)).toBe(true)
  const preview = await erasure.previewErasure(cost.id, false)
  expect(preview.targets.some(item => item.text.includes('Drawing due Saturday'))).toBe(true)
  expect(await erasure.erase(preview, [])).toBe(true)
  expect(JSON.stringify(messages())).toContain('Drawing due Saturday')
  expect(JSON.stringify(messages())).not.toContain('5000')
  await chat.send({ sessionId, text: 'Confirm the deadline.' })
  expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain('5000')
  await memoryRepo.clear()
})

async function openNamedLanes(chat: ReturnType<typeof useChatStore>) {
  await chat.enableTaskContexts()
  const a = await chat.createTaskContext('Build feature')
  const b = await chat.createTaskContext('Review change')
  expect(a).not.toBe(b)
  return { a, b }
}

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4959023399
// ROOT CAUSE:
//
// The approval reviewer read the entire session, including owner text from unrelated tasks.
// It now reads the requesting turn’s projection or refuses when the renderer cannot verify it.
it('scopes Auto review to the requesting turn and rejects obsolete task bindings (Issue #3853)', async () => {
  const { chat, provider, sessionId } = await mountChat()
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const turnId = 'reviewing-turn'
  await chat.send({ sessionId, text: 'ordinary owner text' })
  await chat.enableTaskContexts()
  await chat.createTaskContext('Other task')
  await chat.send({ sessionId, text: 'sibling owner text' })
  await chat.createTaskContext('Current task')
  chat.onBeforeSend(async (_, context) => {
    if (context.turnId === turnId) {
      started.resolve()
      await held.promise
    }
  })
  const sending = chat.send({ sessionId, messageId: turnId, text: 'current owner text' })
  try {
    await Promise.race([started.promise, sending.then(() => {
      throw new Error('Review turn did not start')
    })])
    const { messages, binding } = await chat.getAutoReviewContext(sessionId, turnId)
    expect(binding).toMatchObject({ providerId: 'openai', model: 'fixture-model' })
    expect(binding).toBeDefined()
    const check = binding!.guard.assertProvider
    await expect(check({ providerId: 'openai', request: provider.generation('fixture-model') })).resolves.toBeUndefined()
    await expect(check({ providerId: 'openai', request: provider.generation('different-fixture-model') })).rejects.toThrow(/provider route changed/)
    const request = provider.generation('fixture-model')
    if (request.protocol !== 'chat-completions')
      throw new Error('The fixture requires a local Chat Completions route')
    await expect(check({
      providerId: 'openai',
      request: { ...request, config: { ...request.config, headers: { 'x-fixture-change': 'different' } } },
    })).rejects.toThrow(/provider route changed/)
    expect(JSON.stringify(messages)).toContain('current owner text')
    expect(JSON.stringify(messages)).not.toContain('sibling owner text')
    expect(JSON.stringify(messages)).not.toContain('ordinary owner text')
    await expect(chat.getAutoReviewContext(sessionId, 'other-turn')).rejects.toThrow()
    await expect(chat.getAutoReviewContext(sessionId)).rejects.toThrow()
  }
  finally {
    held.resolve()
    await sending
  }
  await expect(chat.getAutoReviewContext(sessionId, turnId)).rejects.toThrow()
  await chat.disableTaskContexts()
  expect(JSON.stringify((await chat.getAutoReviewContext(sessionId, 'ordinary-turn')).messages)).toContain('ordinary owner text')
})

it('keeps a late, legitimate tool receipt with its task and projects A/B/A independently within one session', async () => {
  const callId = 'fixture-a-receipt'
  const aEvidence = 'checked-note-A-0f39'
  const aOwner = 'build-outline-A-77c1'
  const bOwner = 'review-outline-B-540d'
  const toolStarted = Promise.withResolvers<void>()
  const settleTool = Promise.withResolvers<void>()
  let elicited = false
  const { chat, sessionId, sessions, pinia, requests } = await mountChat({ respond: async (body) => {
    if (latestOwnerText(body)?.includes(aOwner) && !elicited) {
      elicited = true
      return fixtureToolCall(callId)
    }
    return fixtureCompletion('Fixture checked.')
  } })
  const execute = registerNoteReader(pinia, async () => {
    toolStarted.resolve()
    await settleTool.promise
    return aEvidence
  })
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  const sending = chat.send({ sessionId, text: aOwner, tools: [{ name: 'fixture_read_note' }] })
  const completed = sending.then(() => true, () => false)
  try {
    await Promise.race([
      toolStarted.promise,
      completed.then(() => { throw new Error('The request finished before executing its fixture tool') }),
    ])
    await expect(chat.selectTaskContext(b)).rejects.toThrow()
    expect(chat.taskContexts.selectedId).toBe(a)
  }
  finally {
    settleTool.resolve()
    await sending
  }
  expect(execute).toHaveBeenCalledTimes(1)
  const aTool = requests.at(-1)?.messages.find(message => message.role === 'tool' && message.tool_call_id === callId)
  expect(JSON.stringify(aTool?.content)).toContain(aEvidence)

  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: bOwner })
  const bProjection = JSON.stringify(requests.at(-1)?.messages)
  expect(bProjection).toContain(bOwner)
  expect(bProjection).not.toContain(aOwner)
  expect(bProjection).not.toContain(aEvidence)
  expect(bProjection).not.toContain(callId)

  await chat.selectTaskContext(a)
  await chat.send({ sessionId, text: 'resume-build-A-87e3' })
  const aProjection = JSON.stringify(requests.at(-1)?.messages)
  expect(aProjection).toContain(aOwner)
  expect(aProjection).toContain(aEvidence)
  expect(aProjection).toContain(callId)
  expect(aProjection).not.toContain(bOwner)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(sessions.activeSessionId).toBe(sessionId)
  const raw = sessions.getSessionMessages(sessionId)
  expect(raw.filter(message => message.role === 'user')).toHaveLength(3)
  expect(JSON.stringify(raw)).toContain(aOwner)
  expect(JSON.stringify(raw)).toContain(bOwner)
  expect(JSON.stringify(raw)).toContain(aEvidence)
})

it('uses the unchanged unscoped history after opting out', async () => {
  const { chat, sessionId, sessions, requests } = await mountChat()
  await chat.send({ sessionId, text: 'unscoped-root-0b62' })
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  await chat.send({ sessionId, text: 'build-only-3d72' })
  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'review-only-c8ab' })
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('build-only-3d72')

  await chat.disableTaskContexts()
  await chat.send({ sessionId, text: 'unscoped-now-5982' })
  const request = JSON.stringify(requests.at(-1)?.messages)
  for (const marker of ['unscoped-root-0b62', 'build-only-3d72', 'review-only-c8ab', 'unscoped-now-5982'])
    expect(request).toContain(marker)
  expect(sessions.activeSessionId).toBe(sessionId)
  expect(sessions.getSessionMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(4)
})

it('rejects a queued request after A/B/A selection during asynchronous provider setup', async () => {
  const { chat, sessionId, requests, provider, providerSpy } = await mountChat()
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  const enteringProvider = Promise.withResolvers<void>()
  const releaseProvider = Promise.withResolvers<void>()
  providerSpy.mockImplementationOnce(async () => {
    enteringProvider.resolve()
    await releaseProvider.promise
    return provider
  })
  const attempting = chat.send({ sessionId, text: 'unadmitted-A-525e' }).then(
    () => ({ admitted: true as const }),
    error => ({ admitted: false as const, error }),
  )
  try {
    await Promise.race([
      enteringProvider.promise,
      attempting.then(() => { throw new Error('The request did not reach the provider-setup barrier') }),
    ])
    await chat.selectTaskContext(b)
    expect(chat.taskContexts.selectedId).toBe(b)
    await chat.selectTaskContext(a)
    expect(chat.taskContexts.selectedId).toBe(a)
    expect(requests).toHaveLength(0)
  }
  finally {
    releaseProvider.resolve()
    await attempting
  }
  const result = await attempting
  expect(result.admitted).toBe(false)
  if (!result.admitted)
    expect(String(result.error)).toMatch(/task|binding|superseded|stale/i)
  expect(requests).toHaveLength(0)

  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'continue-B-b63c' })
  expect(requests).toHaveLength(1)
  expect(JSON.stringify(requests[0]?.messages)).toContain('continue-B-b63c')
  expect(JSON.stringify(requests[0]?.messages)).not.toContain('unadmitted-A-525e')
})

it('loads task membership again in fresh stores on the same browser device', async () => {
  const original = await mountChat()
  const { chat, sessionId, sessions } = original
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  await chat.send({ sessionId, text: 'persisted-A-696a' })
  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'persisted-B-d0a8' })
  await sessions.persistSessionMessages(sessionId)
  const disk = JSON.stringify(await chatSessionsRepo.getSessionMessages(sessionId))
  expect(disk).toContain('persisted-A-696a')
  expect(disk).toContain('persisted-B-d0a8')
  original.dispose()

  const fresh = await mountChat({ sessionId })
  expect(fresh.chat).not.toBe(chat)
  expect(fresh.chat.taskContexts.enabled).toBe(true)
  expect(fresh.chat.taskContexts.selectedId).toBe(b)
  expect(fresh.chat.taskContexts.tasks.map(task => task.id)).toEqual([a, b])
  await fresh.chat.selectTaskContext(a)
  await fresh.chat.send({ sessionId, text: 'continue-restored-A-8391' })
  const request = JSON.stringify(fresh.requests.at(-1)?.messages)
  expect(request).toContain('persisted-A-696a')
  expect(request).toContain('continue-restored-A-8391')
  expect(request).not.toContain('persisted-B-d0a8')
  expect(JSON.stringify(fresh.sessions.getSessionMessages(sessionId))).toContain('persisted-B-d0a8')
})

it('does not reuse a background summary that finishes after switching to a sibling task', async () => {
  const aSeed = 'large-A-evidence-b92f'
  const lateSummary = 'late-A-summary-612e'
  const summarySignals: Array<AbortSignal | null | undefined> = []
  const summaryRequests: FixtureRequest[] = []
  const releaseSummary = Promise.withResolvers<void>()
  const returnedSummary = Promise.withResolvers<void>()
  const { chat, sessionId, requests } = await mountChat({ respond: async (body, signal) => {
    if (body.messages.some(message => message.role === 'system' && String(message.content).startsWith('Summarize earlier observations'))) {
      summarySignals.push(signal)
      summaryRequests.push(body)
      await releaseSummary.promise
      returnedSummary.resolve()
      return fixtureCompletion(lateSummary)
    }
    if (latestOwnerText(body)?.includes(aSeed))
      return fixtureCompletion(aSeed + 'A'.repeat(95_000))
    return fixtureCompletion('Current fixture answer.')
  } })
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  try {
    for (let turn = 1; turn <= 5; turn++)
      await chat.send({ sessionId, text: `${aSeed}-${turn}` })
    await expect.poll(() => summarySignals.length).toBeGreaterThan(0)
    expect(summaryRequests.every(body => !body.tools?.length)).toBe(true)
    await chat.selectTaskContext(b)
    await expect.poll(() => summarySignals.every(signal => signal?.aborted)).toBe(true)
    releaseSummary.resolve()
    await returnedSummary.promise
    await chat.send({ sessionId, text: 'continue-review-9e5a' })
    const bProjection = JSON.stringify(requests.at(-1)?.messages)
    expect(bProjection).toContain('continue-review-9e5a')
    expect(bProjection).not.toContain(aSeed)
    expect(bProjection).not.toContain(lateSummary)
  }
  finally {
    releaseSummary.resolve()
  }
})

/** A real SDK response body that stays open after its first token until the fixture releases it. */
function heldFixtureStream(text: string, finish: Promise<void>, signal?: AbortSignal | null) {
  const encode = (event: object) => new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
  let closed = false
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const abort = () => {
        if (closed)
          return
        closed = true
        controller.error(signal?.reason ?? new DOMException('Fixture stream aborted', 'AbortError'))
      }
      if (signal?.aborted) {
        abort()
        return
      }
      signal?.addEventListener('abort', abort, { once: true })
      controller.enqueue(encode({ choices: [{ index: 0, delta: { content: `${text} The fixture stream is still open while these words arrive.` }, finish_reason: null }] }))
      void finish.then(() => {
        signal?.removeEventListener('abort', abort)
        if (closed)
          return
        closed = true
        controller.enqueue(encode(fixtureCompletion(' finished')))
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
        controller.close()
      })
    },
    cancel() {
      closed = true
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
}

it('does not dispatch a background summary until foreground settles, then keeps an exact reference beside the lossy summary', async () => {
  const oldMarker = 'on-compact-old-12fd'
  const exactSourceQuestion = 'record-project-code-without-giving-its-value'
  const exactSource = 'ORIGIN_CODE=703D27CBAE4F8B6513ED6C2915C7B154'
  const summaryText = 'on-compact-summary-082c'
  const toolRequest = 'on-compact-probe-1586'
  const callId = 'on-compact-call-9888'
  const receipt = 'on-compact-verified-receipt-8bda'
  const visible = 'on-compact-visible-stream-6631'
  const finishSummary = Promise.withResolvers<void>()
  const summaryConsumed = Promise.withResolvers<void>()
  const finishForeground = Promise.withResolvers<void>()
  const toolEntered = Promise.withResolvers<void>()
  const settleTool = Promise.withResolvers<void>()
  let summarising = false
  let didAskForTool = false
  let foregroundDone = false
  let summaryDone = false
  const { chat, sessionId, sessions, pinia, requests } = await mountChat({ respond: async (body, signal) => {
    if (body.messages.some(message => message.role === 'system' && String(message.content).startsWith('Summarize earlier observations'))) {
      expect(body.tools ?? []).toHaveLength(0)
      expect(JSON.stringify(body.messages)).not.toContain(exactSource)
      summarising = true
      await finishSummary.promise
      return fixtureCompletion(summaryText)
    }
    const input = latestOwnerText(body)
    if (input?.includes(exactSourceQuestion))
      return fixtureCompletion(exactSource)
    if (input?.includes(oldMarker))
      return fixtureCompletion(oldMarker + 'X'.repeat(95_000))
    if (input?.includes(toolRequest)) {
      expect(body.tools?.map(tool => tool.function?.name)).toContain('fixture_read_note')
      if (!didAskForTool) {
        didAskForTool = true
        return fixtureToolCall(callId)
      }
      expect(body.messages.some(message => message.tool_call_id === callId && JSON.stringify(message.content).includes(receipt))).toBe(true)
      return heldFixtureStream(visible, finishForeground.promise, signal)
    }
    return fixtureCompletion('Fixture done.')
  } })
  const execute = registerNoteReader(pinia, async () => {
    toolEntered.resolve()
    await settleTool.promise
    return receipt
  })
  const llm = useLLM(pinia)
  const stream = llm.stream
  vi.spyOn(llm, 'stream').mockImplementation(async (...args) => {
    await stream(...args)
    if (args[3]?.taskTools) {
      summaryDone = true
      summaryConsumed.resolve()
    }
  })
  await chat.enableTaskContexts()
  await chat.createTaskContext('Independent dual line')
  let foreground: Promise<unknown> | undefined
  try {
    await chat.send({ sessionId, text: exactSourceQuestion })
    const original = sessions.getSessionMessages(sessionId).findLast(message => message.role === 'assistant')
    expect(original?.id).toBeTruthy()
    await chat.pinTaskEvidence('origin code', original!.id!, sessionId)
    for (let index = 0; index < 3; index++)
      await chat.send({ sessionId, text: `${oldMarker}-${index}` })
    expect(summarising).toBe(false)

    foreground = chat.send({ sessionId, text: toolRequest, tools: [{ name: 'fixture_read_note' }] }).then((result) => {
      foregroundDone = true
      return result
    })
    await toolEntered.promise
    expect(summarising).toBe(false)
    settleTool.resolve()
    await expect.poll(() => JSON.stringify(chat.activeStreamingMessage?.content)).toContain(visible)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(summaryDone).toBe(false)
    expect(foregroundDone).toBe(false)
    expect(summarising).toBe(false)

    finishForeground.resolve()
    await foreground
    await expect.poll(() => summarising).toBe(true)
    expect(foregroundDone).toBe(true)
    finishSummary.resolve()
    await summaryConsumed.promise
    // Let the background promise settle before another foreground request begins.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    await chat.send({ sessionId, text: 'on-compact-follow-up-edec' })
    const projected = JSON.stringify(requests.at(-1)?.messages)
    expect(projected).toContain(summaryText)
    expect(projected).toContain('Current exact task references')
    expect(projected).toContain(exactSource)
    expect(projected).toContain(receipt)
    expect(projected).toContain(callId)
    expect(execute).toHaveBeenCalledTimes(1)
    const raw = JSON.stringify(sessions.getSessionMessages(sessionId))
    expect(raw).toContain('X'.repeat(95_000))
    expect(raw).toContain(receipt)
    expect(raw).toContain(exactSource)
    expect(raw).not.toContain(summaryText)
  }
  finally {
    settleTool.resolve()
    finishSummary.resolve()
    finishForeground.resolve()
    await foreground?.catch(() => {})
  }
})

it('keeps same-route Responses state but replays only the paired portable receipt after a deliberate route change', async () => {
  const seed = 'build-first-input-5b08'
  const answer = 'verified-build-answer-77c2'
  const receipt = 'exact-receipt-62f4'
  const oldCall = 'old-provider-call-119c'
  const oldItem = 'old-provider-function-item-93b0'
  const oldAnswerItem = 'old-provider-message-item-f1bf'
  const opaque = 'old-provider-reasoning-5fd3'
  const oldRoute = responsesFixture('route-a', step => step === 1
    ? { output: [
        { type: 'reasoning', id: 'old-provider-reasoning-item-36d0', summary: [], encrypted_content: opaque },
        { type: 'function_call', id: oldItem, call_id: oldCall, name: 'fixture_read_note', arguments: '{}' },
      ] }
    : responsesAnswer(answer, step === 2 ? oldAnswerItem : `${oldAnswerItem}-${step}`))
  const newRoute = responsesFixture('route-b', step => responsesAnswer(`reply on route B: ${step}`, `route-b-item-${step}`))
  const { chat, sessionId, sessions, pinia, provider, providerSpy, requests } = await mountChat({ inheritModel: true })
  const consciousness = useConsciousnessStore(pinia)
  const execute = registerNoteReader(pinia, async () => receipt)
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  providerSpy.mockResolvedValue(oldRoute.provider)
  await chat.send({ sessionId, text: seed, tools: [{ name: 'fixture_read_note' }] })

  expect(oldRoute.requests).toHaveLength(2)
  expect(oldRoute.requests[0]?.tools).toContainEqual(expect.objectContaining({ name: 'fixture_read_note' }))
  expect(oldRoute.requests[1]?.input).toContainEqual(expect.objectContaining({ type: 'reasoning', encrypted_content: opaque }))
  expect(oldRoute.requests[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: oldCall, output: receipt }))
  expect(execute).toHaveBeenCalledTimes(1)

  await chat.send({ sessionId, text: 'stay-on-the-original-native-route-8dfe' })
  expect(oldRoute.requests).toHaveLength(3)
  expect(oldRoute.requests[2]?.input).toContainEqual(expect.objectContaining({ type: 'reasoning', encrypted_content: opaque }))
  expect(oldRoute.requests[2]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: oldCall, output: receipt }))
  expect(oldRoute.requests[2]?.tools ?? []).not.toContainEqual(expect.objectContaining({ name: 'fixture_read_note' }))
  expect(execute).toHaveBeenCalledTimes(1)

  consciousness.activeProvider = 'ollama'
  consciousness.activeModel = 'new-fixture-model'
  providerSpy.mockResolvedValue(newRoute.provider)
  await chat.send({ sessionId, text: 'resume-with-new-provider-a6cd' })
  expect(providerSpy).toHaveBeenCalledWith('ollama', 'new-fixture-model')
  expect(newRoute.requests).toHaveLength(1)
  const replay = newRoute.requests[0]!
  expect(replay.model).toBe('new-fixture-model')
  expect(replay.store).toBe(false)
  expect(replay).not.toHaveProperty('previous_response_id')
  expect(replay.tools ?? []).not.toContainEqual(expect.objectContaining({ name: 'fixture_read_note' }))
  const calls = replay.input.filter(item => item.type === 'function_call')
  const receipts = replay.input.filter(item => item.type === 'function_call_output')
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ name: 'fixture_read_note', arguments: '{}' })
  expect(calls[0]?.call_id).toEqual(expect.any(String))
  expect(calls[0]?.call_id).not.toBe(oldCall)
  expect(receipts).toEqual([expect.objectContaining({ call_id: calls[0]!.call_id, output: receipt })])
  const wire = JSON.stringify(replay.input)
  expect(wire).toContain(seed)
  expect(wire).toContain(answer)
  for (const sourceLocal of [oldCall, oldItem, oldAnswerItem, opaque, 'old-provider-reasoning-item-36d0'])
    expect(wire).not.toContain(sourceLocal)
  expect(replay.input.some(item => item.type === 'reasoning')).toBe(false)
  expect(execute).toHaveBeenCalledTimes(1)

  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'review-uses-no-build-evidence-cf16' })
  expect(newRoute.requests).toHaveLength(2)
  expect(JSON.stringify(newRoute.requests[1]?.input)).not.toMatch(/build-first-input|exact-receipt|old-provider/)
  await chat.selectTaskContext(a)
  providerSpy.mockResolvedValue(provider)
  await chat.send({ sessionId, text: 'back-in-chat-completions-3d30' })
  expect(requests).toHaveLength(1)
  const chatWire = JSON.stringify(requests[0]?.messages)
  expect(chatWire).toContain(receipt)
  expect(chatWire).not.toMatch(/old-provider|review-uses-no-build-evidence/)
  expect(requests[0]?.tools ?? []).not.toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'fixture_read_note' }) }))
  expect(execute).toHaveBeenCalledTimes(1)
  expect(sessions.activeSessionId).toBe(sessionId)
})

it('blocks route drift inside a scoped tool turn without retrying the tool or dispatching the next step', async () => {
  let issued = false
  const { chat, sessionId, pinia, requests } = await mountChat({ inheritModel: true, respond: async () => {
    if (!issued) {
      issued = true
      return fixtureToolCall('mid-turn-route-drift-0b74')
    }
    return fixtureCompletion('This step must not be sent.')
  } })
  const consciousness = useConsciousnessStore(pinia)
  const execute = registerNoteReader(pinia, async () => {
    consciousness.activeModel = 'a-model-selected-after-the-turn-started'
    return 'settled-on-initial-route-45f9'
  })
  await chat.enableTaskContexts()
  await chat.createTaskContext('Keep this execution on its admitted route')
  await expect(chat.send({ sessionId, text: 'start-on-old-route-e28a', tools: [{ name: 'fixture_read_note' }] })).rejects.toThrow(/provider|route|configuration|model/i)
  expect(requests.map(request => request.model)).toEqual(['fixture-model'])
  expect(execute).toHaveBeenCalledTimes(1)
})

it('recovers after cancelling a foreground stream when offered tools did not execute', async () => {
  const partial = 'stopped-stream-visible-6e96'
  const finish = Promise.withResolvers<void>()
  const turnId = 'isolated-stop-no-tools'
  const { chat, sessions, sessionId, pinia, requests } = await mountChat({ respond: async (body, signal) => {
    if (latestOwnerText(body)?.includes('pause-this-utterance-d10e'))
      return heldFixtureStream(partial, finish.promise, signal)
    return fixtureCompletion('Fixture done.')
  } })
  await chat.enableTaskContexts()
  const id = await chat.createTaskContext('No tools executed')
  const execute = registerNoteReader(pinia, async () => 'This fixture tool was not requested.')
  const sending = chat.send({ sessionId, messageId: turnId, text: 'pause-this-utterance-d10e', tools: [{ name: 'fixture_read_note' }] }).then(() => undefined, () => undefined)
  try {
    await expect.poll(() => JSON.stringify(chat.activeStreamingMessage?.content)).toContain(partial)
    expect(requests.at(-1)?.tools?.map(tool => tool.function?.name)).toContain('fixture_read_note')
    expect(execute).not.toHaveBeenCalled()
    await chat.cancelTurn({ sessionId, turnId })
  }
  finally {
    finish.resolve()
    await sending
  }
  expect(execute).not.toHaveBeenCalled()
  expect(chat.taskContexts.tasks.find(task => task.id === id)?.incomplete).toBe(false)
  const raw = sessions.getSessionMessages(sessionId)
  expect(raw.some(message => message.role === 'assistant' && message.interrupted && JSON.stringify(message).includes(partial))).toBe(true)

  await chat.send({ sessionId, text: 'recover-stopped-task-1567' })
  expect(requests).toHaveLength(2)
  const next = JSON.stringify(requests.at(-1)?.messages)
  expect(next).toContain('recover-stopped-task-1567')
  expect(next).not.toContain(partial)
})

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4959201223
// ROOT CAUSE:
//
// Cancellation settled the request before its executor returned, releasing the lock to other windows.
// The lease now waits for both the request and all active executors.
it('keeps the session locked until a cancelled tool settles without replaying it (Issue #3853)', async () => {
  const invoked = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const turnId = 'isolated-stop-pending-tool'
  let asked = false
  const { chat, pinia, sessionId, requests } = await mountChat({ respond: async (body) => {
    if (latestOwnerText(body)?.includes('scope-hold-with-tool-6ddd') && !asked) {
      asked = true
      return fixtureToolCall('unsafe-to-guess-result-fixture')
    }
    return fixtureCompletion('Fixture done.')
  } })
  const execute = registerNoteReader(pinia, async () => {
    invoked.resolve()
    await finish.promise
    return 'tool-returned-after-cancel-32ca'
  })
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  const other = await mountChat({ sessionId })
  const sending = chat.send({ sessionId, messageId: turnId, text: 'scope-hold-with-tool-6ddd', tools: [{ name: 'fixture_read_note' }] }).then(() => undefined, () => undefined)
  try {
    await Promise.race([invoked.promise, sending.then(() => {
      throw new Error('No fixture execution occurred')
    })])
    expect(execute).toHaveBeenCalledTimes(1)
    await chat.cancelTurn({ sessionId, turnId })
    await sending
    await expect(other.chat.selectTaskContext(b)).rejects.toThrow(/wait.*active request/i)
    await expect(other.chat.disableTaskContexts()).rejects.toThrow(/wait.*active request/i)
  }
  finally {
    finish.resolve()
    await sending
  }
  expect(chat.taskContexts.tasks.find(task => task.id === a)?.incomplete).toBe(true)

  await expect.poll(async () => (await navigator.locks.query()).held?.some(lock => lock.name?.includes(sessionId))).toBe(false)
  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'continue-sibling-after-tool-cancel-fcc7' })
  await expect(chat.selectTaskContext(a)).rejects.toThrow(/receipt|settled/i)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toMatch(/scope-hold-with-tool|tool-returned-after-cancel/)
})

async function hasOrdinaryLease(sessionId: string) {
  const { held } = await navigator.locks.query()
  return held?.some(lock => lock.mode === 'shared' && lock.name?.includes(sessionId)) ?? false
}

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4962611499
// ROOT CAUSE:
//
// A cancelled request settles before its local executor returns.
// Keep the ordinary mode lease until both have settled.
it('holds ordinary mode through cancellation until the local callback settles (Issue #3853)', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const turnId = 'ordinary-pending-note'
  let offered = false
  const { chat, pinia, sessionId } = await mountChat({ respond: async () => {
    if (!offered) {
      offered = true
      return fixtureToolCall('ordinary-note-call')
    }
    return fixtureCompletion('Synthetic response')
  } })
  const execute = registerNoteReader(pinia, async () => {
    entered.resolve()
    await finish.promise
    return 'Synthetic note'
  })
  const sending = chat.send({ sessionId, messageId: turnId, text: 'Read a test note', tools: [{ name: 'fixture_read_note' }] })
    .then(() => undefined, () => undefined)
  try {
    await Promise.race([entered.promise, sending.then(() => {
      throw new Error('The synthetic callback did not start')
    })])
    expect(await hasOrdinaryLease(sessionId)).toBe(true)
    await chat.cancelTurn({ sessionId, turnId })
    await sending
    expect(await hasOrdinaryLease(sessionId)).toBe(true)
  }
  finally {
    finish.resolve()
    await sending
  }

  await expect.poll(() => hasOrdinaryLease(sessionId)).toBe(false)
  await chat.enableTaskContexts(sessionId)
  expect(execute).toHaveBeenCalledTimes(1)
})

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4962611485
// ROOT CAUSE:
//
// Rerun only checked task mode before running the callback and storing its result.
// Hold the ordinary mode lease through the callback, history write and end hook.
it('holds ordinary mode throughout a historical callback and its history write (Issue #3853)', async () => {
  const { chat, pinia, sessionId, sessions, requests } = await mountChat()
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const endEntered = Promise.withResolvers<void>()
  const endFinish = Promise.withResolvers<void>()
  const toolCallId = 'historical-test-note'
  const messageId = 'synthetic-history'
  const toolName = 'fixture_read_note'
  const args = '{}'
  const execute = registerNoteReader(pinia, async () => {
    entered.resolve()
    await finish.promise
    return 'Synthetic rerun result'
  })
  await sessions.storeMessage(sessionId, {
    id: messageId,
    createdAt: 1,
    role: 'assistant',
    content: '',
    slices: [{ type: 'tool-call', toolCall: { toolCallId, toolCallType: 'function', toolName, args } }],
    tool_results: [],
  })
  chat.onToolCallRerunEnd(async () => {
    endEntered.resolve()
    await endFinish.promise
  })

  const rerun = chat.rerunToolCall({ sessionId, messageId, toolCallId, toolName, args, tools: [{ name: toolName }] })
  try {
    await Promise.race([entered.promise, rerun.then(() => {
      throw new Error('The synthetic callback did not start')
    })])
    expect(await hasOrdinaryLease(sessionId)).toBe(true)
    finish.resolve()
    await Promise.race([endEntered.promise, rerun.then(() => {
      throw new Error('The end hook did not start')
    })])
    expect(JSON.stringify(sessions.getSessionMessages(sessionId))).toContain('Synthetic rerun result')
    expect(await hasOrdinaryLease(sessionId)).toBe(true)
  }
  finally {
    finish.resolve()
    endFinish.resolve()
    await rerun
  }

  await expect.poll(() => hasOrdinaryLease(sessionId)).toBe(false)
  await chat.enableTaskContexts(sessionId)
  expect(requests).toHaveLength(0)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('rejects a non-local image and unsupported provider-managed search before sending either request', async () => {
  const { chat, sessions, sessionId, requests, provider, providerSpy } = await mountChat()
  await chat.enableTaskContexts()
  await chat.createTaskContext('Unsupported input check')
  await expect(chat.send({
    sessionId,
    text: 'fixture-unverified-image-ff7e',
    attachments: [{ type: 'image', mimeType: 'image/png', url: 'https://unverified.compact-fixture.invalid/image.png' }],
  })).rejects.toThrow(/image|attachment|media|local/i)
  expect(requests).toHaveLength(0)

  const responsesFetch = vi.fn(async () => {
    throw new Error('Unsupported fixture request was sent')
  })
  providerSpy.mockResolvedValue({
    generation: model => ({ protocol: 'responses', webSearch: true, config: { model, baseURL: 'https://compact-fixture.invalid/v1/' }, model: responses({ model, baseURL: 'https://compact-fixture.invalid/v1/', fetch: responsesFetch }) }),
  })
  await expect(chat.send({ sessionId, text: 'fixture-provider-managed-search-2b82' })).rejects.toThrow(/provider|search|response|tool/i)
  expect(responsesFetch).not.toHaveBeenCalled()
  expect(requests).toHaveLength(0)

  providerSpy.mockResolvedValue(provider)
  await chat.send({ sessionId, text: 'fixture-supported-text-37b6' })
  expect(requests).toHaveLength(1)
  expect(sessions.getSessionMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(1)
})

it('sends the exact attached image only for its owning task and refuses an existing reference as a new attachment', async () => {
  // One locally synthesized 1x1 PNG, not a network URL or a stub of the asset repository.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQMgn7DwAClAGcHVtGXwAAAABJRU5ErkJggg=='
  const imageUri = `data:image/png;base64,${png}`
  const sourceCallId = 'image-chat-receipt-36ea'
  const receipt = 'exact-image-companion-receipt-5ccf'
  let called = false
  const { chat, sessionId, sessions, pinia, requests, providerSpy } = await mountChat({ respond: async () => {
    if (!called) {
      called = true
      return fixtureToolCall(sourceCallId)
    }
    return fixtureCompletion('Image fixture complete.')
  } })
  const execute = registerNoteReader(pinia, async () => receipt)
  const consciousness = useConsciousnessStore(pinia)
  vi.mocked(consciousness.getModelsForProvider).mockResolvedValue([
    { id: 'fixture-model', name: 'Fixture visual model', provider: 'openai', inputModalities: ['text', 'image'] },
  ])
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  await chat.send({
    sessionId,
    text: 'inspect-A-image-8c69',
    attachments: [{ type: 'image', mimeType: 'image/png', data: png }],
    tools: [{ name: 'fixture_read_note' }],
  })
  expect(requests).toHaveLength(2)
  expect(execute).toHaveBeenCalledTimes(1)
  const bytes = Uint8Array.from(atob(png), value => value.charCodeAt(0))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const ref = `airi-asset:${Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')}`
  const raw = JSON.stringify(sessions.getSessionMessages(sessionId))
  expect(raw).toContain(ref)
  expect(raw).not.toContain(png)
  const initial = JSON.stringify(requests[0]?.messages)
  expect(initial).toContain(imageUri)
  expect(initial).not.toContain(ref)

  await chat.selectTaskContext(b)
  await expect(chat.send({
    sessionId,
    text: 'try-A-reference-in-B-c246',
    attachments: [{ type: 'image', mimeType: 'image/png', url: ref }],
  })).rejects.toThrow(/media|attach|reference/i)
  expect(requests).toHaveLength(2)
  const responses = responsesFixture('image-route', step => responsesAnswer('Responses image fixture.', `responses-image-fixture-${step}`))
  providerSpy.mockResolvedValue(responses.provider)
  await chat.send({ sessionId, text: 'review-B-with-no-image-55f1' })
  const sibling = JSON.stringify(responses.requests[0]?.input)
  expect(sibling).toContain('review-B-with-no-image-55f1')
  expect(sibling).not.toContain(png)
  expect(sibling).not.toContain(ref)
  expect(sibling).not.toContain('inspect-A-image-8c69')
  expect(sibling).not.toContain(receipt)

  await chat.selectTaskContext(a)
  await chat.send({ sessionId, text: 'resume-image-A-a632' })
  expect(requests).toHaveLength(2)
  expect(responses.requests).toHaveLength(2)
  const input = responses.requests[1]!.input
  const resumed = JSON.stringify(input)
  expect(resumed).toContain(imageUri)
  expect(resumed).not.toContain('review-B-with-no-image-55f1')
  expect(resumed).not.toContain(ref)
  expect(resumed).not.toContain(sourceCallId)
  const paired = input.find(item => item.type === 'function_call' && item.name === 'fixture_read_note')
  expect(paired?.call_id).toEqual(expect.any(String))
  expect(input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: paired!.call_id, output: receipt }))
  expect(execute).toHaveBeenCalledTimes(1)
})

it('uses a completed voice transcript as task text, even for a native-audio model, and rejects raw or pending voice', async () => {
  // Two samples of synthetic 8 kHz PCM WAV; no microphone or ASR request is needed.
  const wav = 'UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQQAAADoAxj8'
  const transcript = 'completed scoped voice transcript e754'
  const voiceId = 'scoped-completed-voice-ff8c'
  const { chat, sessionId, sessions, pinia, requests, providerSpy } = await mountChat()
  const consciousness = useConsciousnessStore(pinia)
  vi.mocked(consciousness.getModelsForProvider).mockResolvedValue([
    { id: 'fixture-model', name: 'Fixture audio model', provider: 'openai', inputModalities: ['text', 'audio'] },
  ])
  const { a, b } = await openNamedLanes(chat)
  await chat.selectTaskContext(a)
  await expect(chat.submit({
    sessionId,
    messageId: 'scoped-pending-voice-aa91',
    text: '',
    audioTranscriptPending: true,
    attachments: [{ type: 'audio', mimeType: 'audio/wav', data: wav }],
  })).rejects.toThrow(/transcript|voice|audio/i)
  await expect(chat.submit({
    sessionId,
    messageId: 'scoped-no-transcript-f993',
    text: '',
    attachments: [{ type: 'audio', mimeType: 'audio/wav', data: wav }],
  })).rejects.toThrow(/transcript|voice|audio/i)
  expect(requests).toHaveLength(0)
  expect(sessions.getSessionMessages(sessionId).some(message => ['scoped-pending-voice-aa91', 'scoped-no-transcript-f993'].includes(message.id ?? ''))).toBe(false)

  const turnComplete = Promise.withResolvers<void>()
  const unsubscribe = chat.onChatTurnComplete(async () => {
    turnComplete.resolve()
  })
  try {
    await chat.submit({ sessionId, messageId: voiceId, text: '', attachments: [{ type: 'audio', mimeType: 'audio/wav', data: wav, transcript }] })
    await turnComplete.promise
    await expect.poll(() => chat.taskContexts.tasks.find(task => task.id === a)?.incomplete).toBe(false)
  }
  finally {
    unsubscribe()
  }
  expect(requests).toHaveLength(1)
  const first = JSON.stringify(requests[0]?.messages)
  expect(first).toContain(transcript)
  expect(first).not.toMatch(/input_audio|airi-asset:/)
  expect(first).not.toContain(wav)
  const record = sessions.getSessionMessages(sessionId).find(message => message.id === voiceId)
  expect(record).toMatchObject({ role: 'user', audioTranscripts: [transcript] })
  expect(JSON.stringify(record)).toContain('airi-asset:')

  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'sibling-task-is-not-listening-baf5' })
  expect(JSON.stringify(requests[1]?.messages)).not.toContain(transcript)
  expect(JSON.stringify(requests[1]?.messages)).not.toContain(wav)
  await chat.selectTaskContext(a)
  const responses = responsesFixture('voice-route', () => responsesAnswer('Voice fixture complete.', 'voice-variant-item'))
  providerSpy.mockResolvedValue(responses.provider)
  await chat.send({ sessionId, text: 'resume-own-voice-as-text-5905' })
  expect(requests).toHaveLength(2)
  expect(responses.requests).toHaveLength(1)
  const resumed = JSON.stringify(responses.requests[0]?.input)
  expect(resumed).toContain(transcript)
  expect(resumed).not.toMatch(/input_audio|airi-asset:|sibling-task-is-not-listening/)
  expect(resumed).not.toContain(wav)
})

it('cancels a task send while it is queued in provider preparation and accepts a subsequent send', async () => {
  const { chat, sessionId, sessions, requests, provider, providerSpy } = await mountChat()
  await chat.enableTaskContexts()
  const id = await chat.createTaskContext('Queued fixture')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  providerSpy.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return provider
  })
  const queued = chat.send({ sessionId, text: 'canceled-while-queued-af73' }).then(() => undefined, () => undefined)
  try {
    await Promise.race([
      entered.promise,
      queued.then(() => { throw new Error('The queued send did not reach provider preparation') }),
    ])
    await chat.cancelPendingSends(sessionId)
  }
  finally {
    release.resolve()
    await queued
  }
  expect(requests).toHaveLength(0)
  expect(chat.taskContexts.tasks.find(task => task.id === id)?.incomplete).toBe(false)
  expect(JSON.stringify(sessions.getSessionMessages(sessionId))).not.toContain('canceled-while-queued-af73')

  await chat.send({ sessionId, text: 'queued-recovery-977d' })
  expect(requests).toHaveLength(1)
  expect(JSON.stringify(requests[0]?.messages)).toContain('queued-recovery-977d')
})

it('keeps task opt-in out of an ordinary Retry history cut in another store', async () => {
  const first = await mountChat()
  await first.chat.send({ sessionId: first.sessionId, text: 'original retry fixture' })
  const original = first.sessions.getSessionMessages(first.sessionId)
  const originalIds = original.filter(message => message.role === 'user' || message.role === 'assistant').map(message => message.id)
  const index = original.findIndex(message => message.role === 'assistant')
  expect(index).toBeGreaterThan(-1)

  const second = await mountChat({ sessionId: first.sessionId })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  first.providerSpy.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    throw new Error('Retry provider fixture unavailable')
  })
  const retry = first.chat.retry({ sessionId: first.sessionId, index }).then(() => undefined, error => error)
  try {
    await Promise.race([
      entered.promise,
      retry.then(() => { throw new Error('Retry never reached provider preparation') }),
    ])
    await expect(second.chat.enableTaskContexts(first.sessionId)).rejects.toThrow()
    expect(second.chat.taskContexts.enabled).toBe(false)
  }
  finally {
    release.resolve()
    await retry
  }

  expect(await retry).toMatchObject({ message: expect.stringContaining('Retry provider fixture unavailable') })
  expect(first.requests).toHaveLength(1)
  expect(first.sessions.getSessionMessages(first.sessionId).filter(message => message.role === 'user' || message.role === 'assistant').map(message => message.id)).toEqual(originalIds)
  await second.chat.enableTaskContexts(first.sessionId)
  expect(second.chat.taskContexts.enabled).toBe(true)
})

it('rechecks a deletion preview and never restores the erased id from an old backup', async () => {
  const { pinia } = await mountChat()
  const memory = useMemoryStore(pinia)
  const erasure = useMemoryErasureStore(pinia)
  await memory.ready()
  await memoryRepo.clear()
  const cost = (await memory.write({ body: 'Budget five thousand', description: 'Project budget' }, 'planner'))!
  const note = (await memory.write({ body: 'Project budget note', description: 'Note' }, 'planner'))!
  const different = (await memory.write({ body: 'Project budget note', description: 'Other' }, 'other'))!
  const stale = await erasure.previewErasure(cost.id, false)
  expect(stale.candidates.map(item => item.key)).toEqual([note.id])
  await memory.write({ id: cost.id, body: 'Budget six thousand', description: 'Project budget' }, 'planner')
  expect(await erasure.erase(stale, [])).toBe(false)
  await erasure.previewErasure(cost.id, false)
  await memory.write({ id: note.id, body: 'Project budget revised note', description: 'Note' }, 'planner')
  await expect(erasure.previewErasure(cost.id, false, [note.id])).rejects.toThrow('The memories changed')
  const preview = await erasure.previewErasure(cost.id, true)
  expect(preview.candidates.map(item => item.key)).toContain(different.id)
  expect(await erasure.erase(preview, [note.id])).toBe(false)
  const reviewed = await erasure.previewErasure(cost.id, true, [note.id])
  expect(await erasure.erase(reviewed, [note.id])).toBe(true)
  expect(await erasure.erase(reviewed, [])).toBe(false)
  expect(memory.allEntries.map(item => item.id)).toEqual([different.id])
  expect(await memory.setDisabled(cost.id, false)).toBe(false)
  expect(await memory.write({ id: cost.id, body: 'Budget seven thousand', description: 'Budget' }, 'planner')).toBeUndefined()
  await memory.restoreState({ enabled: true, entries: [cost, note, different] })
  expect(memory.entries.map(item => item.id)).toEqual([different.id])
  expect((await memoryRepo.readForSync()).erased).toEqual(new Set([note.id, cost.id]))
  await memoryRepo.clear()
})

it('reviews the history and sources of another memory before deletion', async () => {
  const { chat, sessionId, sessions, pinia } = await mountChat()
  const memory = useMemoryStore(pinia)
  const erasure = useMemoryErasureStore(pinia)
  await memory.ready()
  await memoryRepo.clear()
  try {
    const original = (await memory.write({ description: 'Drawing budget', body: 'Budget 5000' }, 'default'))!
    const messages = () => sessions.getSessionMessages(sessionId)
    await chat.send({ sessionId, text: 'Due Tuesday, budget 4000.' })
    const messageId = messages().findLast(message => message.role === 'user')!.id!
    const note = (await memory.write({ description: 'Budget', body: 'budget 4000' }, 'default', { sessionId, messageId, quote: 'budget 4000' }))!
    await memory.write({ id: note.id, description: 'Budget', body: 'Now 5000' }, 'default')
    const task = (await memory.write({ description: 'Budget', body: 'Budget 2000' }, 'default', { sessionId: 'another-task', messageId: 'task-1', task: true }))!
    const initial = await erasure.previewErasure(original.id, false)
    expect(initial.candidates.map(item => item.key)).toContain(note.id)
    expect(initial.candidates.map(item => item.key)).not.toContain(task.id)
    expect(initial.targets.some(item => item.text.includes('Due Tuesday'))).toBe(false)
    expect(await erasure.erase(initial, [note.id])).toBe(false)
    const reviewed = await erasure.previewErasure(original.id, false, [note.id])
    expect(reviewed.targets.some(item => item.text.includes('Due Tuesday'))).toBe(true)
    expect(reviewed.candidates.find(item => item.key === note.id)?.text).toContain('budget 4000')
    expect(await erasure.erase(reviewed, [note.id])).toBe(true)
    expect(JSON.stringify(messages())).toContain('Due Tuesday')
    expect(JSON.stringify(messages())).not.toContain('budget 4000')
    expect(memory.allEntries.map(entry => entry.id)).toEqual([task.id])
  }
  finally {
    await memoryRepo.clear()
  }
})
