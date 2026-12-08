import type { GenerationProvider } from '@proj-airi/provider-inference'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { chatSessionsRepo } from '../database/repos/chat-sessions.repo'
import { useLLM } from './ai/chat-llm/llm'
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
  model?: string
  tools?: Array<{ type?: string, function?: { name?: string } }>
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

async function mountChat(options: { sessionId?: string, inheritModel?: boolean, respond?: (request: FixtureRequest, signal?: AbortSignal | null) => Promise<unknown> } = {}) {
  const modules = {
    consciousness: { provider: 'openai', model: 'fixture-model' },
    vision: { provider: '', model: '' },
    speech: { provider: '', model: '', voice_id: '' },
  }
  const cardModules = options.inheritModel ? { ...modules, consciousness: { provider: '', model: '' } } : modules
  localStorage.setItem('airi-cards', JSON.stringify([['default', { name: 'Fixture', version: '1.0', extensions: { airi: { agents: {}, modules: cardModules, contextWindow: -1 } } }]]))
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
      if (chunk instanceof Response)
        return chunk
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

it('keeps the task foreground tool stream independent of an in-flight background summary, then applies the summary without replay', async () => {
  const oldMarker = 'on-compact-old-12fd'
  const summaryText = 'on-compact-summary-082c'
  const toolRequest = 'on-compact-probe-1586'
  const callId = 'on-compact-call-9888'
  const receipt = 'on-compact-verified-receipt-8bda'
  const visible = 'on-compact-visible-stream-6631'
  const finishSummary = Promise.withResolvers<void>()
  const summaryConsumed = Promise.withResolvers<void>()
  const finishForeground = Promise.withResolvers<void>()
  let summarising = false
  let didAskForTool = false
  let foregroundDone = false
  let summaryDone = false
  const { chat, sessionId, sessions, pinia, requests } = await mountChat({ respond: async (body, signal) => {
    if (body.messages.some(message => message.role === 'system' && String(message.content).startsWith('Summarize earlier observations'))) {
      expect(body.tools ?? []).toHaveLength(0)
      summarising = true
      await finishSummary.promise
      return fixtureCompletion(summaryText)
    }
    const input = latestOwnerText(body)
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
  const execute = registerNoteReader(pinia, async () => receipt)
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
    for (let index = 0; index < 5; index++)
      await chat.send({ sessionId, text: `${oldMarker}-${index}` })
    await expect.poll(() => summarising).toBe(true)
    expect(summaryDone).toBe(false)

    foreground = chat.send({ sessionId, text: toolRequest, tools: [{ name: 'fixture_read_note' }] }).then((result) => {
      foregroundDone = true
      return result
    })
    await expect.poll(() => JSON.stringify(chat.activeStreamingMessage?.content)).toContain(visible)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(summaryDone).toBe(false)
    expect(foregroundDone).toBe(false)
    finishSummary.resolve()
    await summaryConsumed.promise
    expect(foregroundDone).toBe(false)

    finishForeground.resolve()
    await foreground
    await chat.send({ sessionId, text: 'on-compact-follow-up-edec' })
    const projected = JSON.stringify(requests.at(-1)?.messages)
    expect(projected).toContain(summaryText)
    expect(projected).toContain(receipt)
    expect(projected).toContain(callId)
    expect(execute).toHaveBeenCalledTimes(1)
    const raw = JSON.stringify(sessions.getSessionMessages(sessionId))
    expect(raw).toContain('X'.repeat(95_000))
    expect(raw).toContain(receipt)
    expect(raw).not.toContain(summaryText)
  }
  finally {
    finishSummary.resolve()
    finishForeground.resolve()
    await foreground?.catch(() => {})
  }
})

it('blocks a model or endpoint change without a wire request and can resume the same task under its original configuration', async () => {
  const { chat, sessionId, pinia, requests, provider, providerSpy } = await mountChat({ inheritModel: true })
  const consciousness = useConsciousnessStore(pinia)
  await chat.enableTaskContexts()
  const id = await chat.createTaskContext('Pinned provider')
  await chat.send({ sessionId, text: 'original-task-facts-6732' })
  expect(requests.at(-1)?.model).toBe('fixture-model')

  consciousness.activeModel = 'different-fixture-model'
  await expect(chat.send({ sessionId, text: 'changed-model-0af9' })).rejects.toThrow(/provider configuration/i)
  expect(requests).toHaveLength(1)
  consciousness.activeModel = 'fixture-model'

  const alternate: GenerationProvider = { generation: (model) => {
    const request = provider.generation(model)
    if (request.protocol !== 'chat-completions')
      throw new Error('Unexpected fixture protocol')
    return { ...request, config: { ...request.config, baseURL: 'https://another-compact-fixture.invalid/v1/' } }
  } }
  providerSpy.mockResolvedValue(alternate)
  await expect(chat.send({ sessionId, text: 'changed-endpoint-e53b' })).rejects.toThrow(/provider configuration/i)
  expect(requests).toHaveLength(1)

  providerSpy.mockResolvedValue(provider)
  await chat.selectTaskContext(id)
  await chat.send({ sessionId, text: 'resume-original-792f' })
  expect(requests).toHaveLength(2)
  expect(requests.at(-1)?.model).toBe('fixture-model')
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('original-task-facts-6732')
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('resume-original-792f')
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

it('does not guess completion or run a tool twice when cancelling an in-flight task with unsettled execution', async () => {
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
  const sending = chat.send({ sessionId, messageId: turnId, text: 'scope-hold-with-tool-6ddd', tools: [{ name: 'fixture_read_note' }] }).then(() => undefined, () => undefined)
  try {
    await Promise.race([invoked.promise, sending.then(() => {
      throw new Error('No fixture execution occurred')
    })])
    expect(execute).toHaveBeenCalledTimes(1)
    await chat.cancelTurn({ sessionId, turnId })
  }
  finally {
    finish.resolve()
    await sending
  }
  expect(chat.taskContexts.tasks.find(task => task.id === a)?.incomplete).toBe(true)

  await chat.selectTaskContext(b)
  await chat.send({ sessionId, text: 'continue-sibling-after-tool-cancel-fcc7' })
  await expect(chat.selectTaskContext(a)).rejects.toThrow(/receipt|settled/i)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toMatch(/scope-hold-with-tool|tool-returned-after-cancel/)
})

it('refuses scoped attachment and Responses routes before dispatch, then accepts the supported text route', async () => {
  const { chat, sessions, sessionId, requests, provider, providerSpy } = await mountChat()
  await chat.enableTaskContexts()
  await chat.createTaskContext('Unsupported input check')
  await expect(chat.send({
    sessionId,
    text: 'fixture-image-attempt-ff7e',
    attachments: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
  })).rejects.toThrow(/typed owner text|attachment/i)
  expect(requests).toHaveLength(0)

  const responsesFetch = vi.fn(async () => {
    throw new Error('Unsupported fixture request was sent')
  })
  providerSpy.mockResolvedValue({
    generation: model => ({ protocol: 'responses', webSearch: false, config: { model, baseURL: 'https://compact-fixture.invalid/v1/', fetch: responsesFetch } }),
  })
  await expect(chat.send({ sessionId, text: 'fixture-responses-attempt-2b82' })).rejects.toThrow(/Stateless Chat Completions/i)
  expect(responsesFetch).not.toHaveBeenCalled()
  expect(requests).toHaveLength(0)

  providerSpy.mockResolvedValue(provider)
  await chat.send({ sessionId, text: 'fixture-supported-text-37b6' })
  expect(requests).toHaveLength(1)
  expect(sessions.getSessionMessages(sessionId).filter(message => message.role === 'user')).toHaveLength(1)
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
