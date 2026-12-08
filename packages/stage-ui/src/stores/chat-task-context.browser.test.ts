import type { GenerationProvider } from '@proj-airi/provider-inference'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { chatSessionsRepo } from '../database/repos/chat-sessions.repo'
import { useLlmToolsStore } from './ai/chat-llm/tools'
import { useChatStore } from './chat'
import { useChatSessionStore } from './chat/session-store'
import { useModsServerChannelStore } from './mods/api/channel-server'
import { useConsciousnessStore } from './modules/consciousness'

interface FixtureMessage {
  role: string
  content?: unknown
  tool_call_id?: string
}

interface FixtureRequest {
  messages: FixtureMessage[]
  tools?: unknown[]
}

const piniaCleanups = new Set<() => void>()

function fixtureCompletion(content: string) {
  return { choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }
}

function fixtureToolCall(id: string) {
  return { choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'fixture_read_note', arguments: '{}' } }] },
    finish_reason: 'tool_calls',
  }] }
}

function latestOwnerText(request: FixtureRequest) {
  return JSON.stringify(request.messages.findLast(message => message.role === 'user')?.content)
}

async function mountChat(options: { sessionId?: string, respond?: (request: FixtureRequest, signal?: AbortSignal | null) => Promise<unknown> } = {}) {
  const modules = {
    consciousness: { provider: 'openai', model: 'fixture-model' },
    vision: { provider: '', model: '' },
    speech: { provider: '', model: '', voice_id: '' },
  }
  localStorage.setItem('airi-cards', JSON.stringify([['default', { name: 'Fixture', version: '1.0', extensions: { airi: { agents: {}, modules, contextWindow: -1 } } }]]))
  localStorage.setItem('airi-card-module-defaults', JSON.stringify(modules))
  // The desktop has already selected a character before it initializes its chat index.
  localStorage.setItem('airi-card-active-id', 'default')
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
  const provider: GenerationProvider = { generation: model => ({ protocol: 'chat-completions', config: {
    model,
    baseURL: 'https://compact-fixture.invalid/v1/',
    fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as FixtureRequest
      requests.push(body)
      const chunk = options.respond ? await options.respond(body, init?.signal) : fixtureCompletion('fixture complete')
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    },
  } }) }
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
    type: 'function',
    requiresExplicitSelection: true,
    function: { name: 'fixture_read_note', description: 'Reads a synthetic note.', parameters: { type: 'object', properties: {} } },
    execute,
  })
  return execute
}

afterEach(() => {
  for (const dispose of piniaCleanups)
    dispose()
  vi.restoreAllMocks()
  localStorage.clear()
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

async function openNamedLanes(chat: ReturnType<typeof useChatStore>) {
  await chat.enableTaskContexts()
  const a = await chat.createTaskContext('Build feature')
  const b = await chat.createTaskContext('Review change')
  expect(a).not.toBe(b)
  return { a, b }
}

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
