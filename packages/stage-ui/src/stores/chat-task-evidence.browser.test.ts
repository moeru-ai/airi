import type { GenerationProvider } from '@proj-airi/provider-inference'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { useChatStore } from './chat'
import { useChatSessionStore } from './chat/session-store'
import { useModsServerChannelStore } from './mods/api/channel-server'
import { useConsciousnessStore } from './modules/consciousness'

interface WireMessage {
  role: string
  content?: unknown
}

const aFirst = '7aF0C918e3D265B47fA2906C8b1e5D37'
const aCorrected = 'b93Ea6150dc472A8F13bda84605C7e29'
const bDifferent = '4DE197c6a2eB8537F0c34B968A72de51'
const regularReply = 'Ordinary fixture reply tracking no exact reference.'
const cleanups = new Set<() => void>()

const stage = defineComponent({
  setup() {
    useChatStore()
    return () => h('div')
  },
})

async function mountEvidenceChat(existingId?: string) {
  const modules = {
    consciousness: { provider: 'openai', model: 'evidence-test-model' },
    vision: { provider: '', model: '' },
    speech: { provider: '', model: '', voice_id: '' },
  }
  localStorage.setItem('airi-cards', JSON.stringify([['default', { name: 'Exact-reference fixture', version: '1.0', extensions: { airi: { agents: {}, modules, contextWindow: -1 } } }]]))
  localStorage.setItem('airi-card-module-defaults', JSON.stringify(modules))
  localStorage.setItem('airi-card-active-id', 'default')
  localStorage.setItem('settings/connection/websocket-url', 'ws://127.0.0.1:0/')

  const pinia = createPinia()
  const view = await render(stage, { global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] } })
  const chat = useChatStore(pinia)
  const sessions = useChatSessionStore(pinia)
  const consciousness = useConsciousnessStore(pinia)
  const requests: WireMessage[][] = []
  let reply = regularReply
  const provider: GenerationProvider = {
    generation: model => ({ protocol: 'chat-completions', config: {
      model,
      baseURL: 'https://task-evidence-fixture.invalid/v1/',
      fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe('https://task-evidence-fixture.invalid/v1/chat/completions')
        const body = JSON.parse(String(init?.body)) as { messages: WireMessage[] }
        requests.push(body.messages)
        const chunk = { choices: [{ index: 0, delta: { content: reply }, finish_reason: 'stop' }] }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    } }),
  }
  consciousness.activeProvider = modules.consciousness.provider
  consciousness.activeModel = modules.consciousness.model
  vi.spyOn(consciousness, 'getModelsForProvider').mockResolvedValue([])
  vi.spyOn(consciousness, 'getChatProviderInstance').mockResolvedValue(provider)
  function dispose() {
    if (!cleanups.delete(dispose))
      return
    chat.dispose()
    useModsServerChannelStore(pinia).dispose()
    view.unmount()
    disposePinia(pinia)
  }
  cleanups.add(dispose)

  await sessions.initialize()
  const sessionId = existingId ?? await sessions.createSession(sessions.sessionMetas[sessions.activeSessionId]?.characterId ?? 'default')
  if (existingId)
    expect(await sessions.loadSession(existingId)).toBe(true)

  const history = () => sessions.getSessionMessages(sessionId)
  const raw = () => JSON.stringify(history())
  const wire = () => JSON.stringify(requests.at(-1))
  async function send(text: string, answer = regularReply) {
    const before = requests.length
    reply = answer
    await chat.send({ sessionId, text })
    expect(requests).toHaveLength(before + 1)
    const assistant = history().findLast(message => message.role === 'assistant')
    expect(assistant?.id).toBeTruthy()
    return assistant!.id!
  }

  return { chat, sessions, sessionId, history, raw, requests, wire, send, dispose }
}

function explicitReferences(messages: WireMessage[]) {
  return messages.filter(message => String(JSON.stringify(message.content)).includes('Current exact task references'))
}

afterEach(() => {
  for (const dispose of cleanups)
    dispose()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.clear()
})

it('keeps exact owner-selected revisions across a new store and never republishes a revoked reply or leaks it to the sibling task', async () => {
  let f = await mountEvidenceChat()
  await f.chat.enableTaskContexts()
  const a = await f.chat.createTaskContext('First workspace')
  const b = await f.chat.createTaskContext('Second workspace')
  await f.chat.selectTaskContext(a)
  const old = await f.send('Set the initial release seal for the first workspace.', `Original Seal: ${aFirst}`)
  const originalRaw = f.raw()
  await f.chat.pinTaskEvidence('Release Seal', old)
  expect(f.raw()).toBe(originalRaw)
  await f.send('Continue with the first release seal.')
  expect(f.wire().split(aFirst)).toHaveLength(2)
  expect(explicitReferences(f.requests.at(-1)!)).toHaveLength(1)

  const next = await f.send('Set the corrected release seal for the first workspace.', `Corrected Seal: ${aCorrected}`)
  const beforeCorrection = f.raw()
  await f.chat.pinTaskEvidence('release seal', next)
  await expect(f.chat.pinTaskEvidence('release seal', old)).rejects.toThrow()
  expect(f.raw()).toBe(beforeCorrection)
  await f.send('Continue with the corrected release seal.')
  expect(f.wire().split(aCorrected)).toHaveLength(2)
  expect(f.wire()).not.toContain(aFirst)

  await f.chat.selectTaskContext(b)
  await expect(f.chat.pinTaskEvidence('release seal', next)).rejects.toThrow()
  const sibling = await f.send('Set the second workspace release seal.', `Sibling Seal: ${bDifferent}`)
  await f.chat.pinTaskEvidence('release seal', sibling)
  await f.send('Continue the second workspace.')
  expect(f.wire().split(bDifferent)).toHaveLength(2)
  expect(f.wire()).not.toContain(aFirst)
  expect(f.wire()).not.toContain(aCorrected)

  await f.chat.selectTaskContext(a)
  const { sessionId } = f
  await f.sessions.persistSessionMessages(sessionId)
  const beforeReload = f.raw()
  f.dispose()

  f = await mountEvidenceChat(sessionId)
  expect(f.raw()).toBe(beforeReload)
  expect(f.chat.taskContexts.selectedId).toBe(a)
  await f.send('Resume the saved first workspace.')
  expect(f.wire().split(aCorrected)).toHaveLength(2)
  expect(f.wire()).not.toContain(aFirst)
  expect(f.wire()).not.toContain(bDifferent)
  const refs = explicitReferences(f.requests.at(-1)!)
  expect(refs).toHaveLength(1)
  expect(refs[0]?.role).toBe('user')
  expect(JSON.stringify(f.requests.at(-1)?.findLast(message => message.role === 'user')?.content)).toContain('Resume the saved first workspace.')

  const beforeRevoke = f.raw()
  await f.chat.revokeTaskEvidence('ReLeAsE Seal')
  expect(f.raw()).toBe(beforeRevoke)
  await f.send('Check the now-revoked first-workspace reference.')
  expect(f.wire()).not.toContain(aFirst)
  expect(f.wire()).not.toContain(aCorrected)
  expect(f.wire()).not.toContain(bDifferent)
  expect(JSON.stringify(explicitReferences(f.requests.at(-1)!))).toContain('revoked')

  const beforeOff = f.raw()
  await f.chat.disableTaskContexts()
  expect(f.raw()).toBe(beforeOff)
  await f.send('Unscoped raw history after opting out.')
  expect(f.wire()).toContain(aFirst)
  expect(f.wire()).toContain(aCorrected)
  expect(f.wire()).toContain(bDifferent)
  expect(explicitReferences(f.requests.at(-1)!)).toHaveLength(0)
})

it('does not project a pinned source when its original bytes diverge; the same-session sibling still works', async () => {
  const f = await mountEvidenceChat()
  await f.chat.enableTaskContexts()
  const a = await f.chat.createTaskContext('First workspace')
  const b = await f.chat.createTaskContext('Second workspace')
  await f.chat.selectTaskContext(a)
  const sourceId = await f.send('Provide the first workspace seal.', `Original: ${aFirst}`)
  await f.chat.pinTaskEvidence('Release seal', sourceId)
  await f.chat.selectTaskContext(b)
  const sibling = await f.send('Provide a second workspace seal.', `Independent: ${bDifferent}`)
  await f.chat.pinTaskEvidence('Release seal', sibling)
  await f.chat.selectTaskContext(a)

  const edited = `Benign source edit: ${aCorrected}`
  const raw = JSON.parse(f.raw()) as ReturnType<typeof f.history>
  const source = raw.find(message => message.id === sourceId)
  if (source?.role !== 'assistant' || !source.generationTranscript?.rounds[0])
    throw new Error('Fixture has no stored original assistant transcript')
  source.generationTranscript.rounds[0].content = [{ type: 'text', text: edited }]
  f.sessions.setSessionMessages(f.sessionId, raw)
  const authorJournal = () => JSON.stringify(f.history().filter(message => message.role === 'user' || message.role === 'assistant'))
  const afterEdit = authorJournal()

  const count = f.requests.length
  await expect(f.chat.send({ sessionId: f.sessionId, text: 'Read the exact first reference after a source edit.' })).rejects.toThrow()
  expect(f.requests).toHaveLength(count)
  expect(authorJournal()).toBe(afterEdit)
  expect(f.history().at(-1)).toMatchObject({ role: 'error', content: expect.stringContaining('does not match a current original reply') })

  await f.chat.selectTaskContext(b)
  await f.send('Read the unchanged second-workspace reference.')
  expect(f.wire().split(bDifferent)).toHaveLength(2)
  expect(f.wire()).not.toContain(aFirst)
  expect(f.wire()).not.toContain(aCorrected)
})

it('enforces the exact-reference byte budgets without deleting any original or changing prior admitted references', async () => {
  const f = await mountEvidenceChat()
  await f.chat.enableTaskContexts()
  await f.chat.createTaskContext('Fixture reference budget')
  const sources = ['first', 'second', 'third', 'fourth'].map(word => `${word} ${'Z'.repeat(2029)}`)
  const ids: string[] = []
  for (const [index, text] of sources.entries())
    ids.push(await f.send(`Generate source ${String(index)}`, text))
  const utf8 = await f.send('Generate a separate multibyte source.', 'é'.repeat(1025))

  const before = f.raw()
  for (const [index, id] of ids.slice(0, 3).entries())
    await f.chat.pinTaskEvidence(`Key ${String(index)}`, id)
  await expect(f.chat.pinTaskEvidence('Key 3', ids[3]!)).rejects.toThrow(/byte budget/i)
  await expect(f.chat.pinTaskEvidence('UTF eight', utf8)).rejects.toThrow()
  expect(f.raw()).toBe(before)

  await f.send('Observe previously admitted references after an overflow.')
  const refs = explicitReferences(f.requests.at(-1)!)
  expect(refs).toHaveLength(1)
  const text = JSON.stringify(refs)
  for (const reference of sources.slice(0, 3))
    expect(text).toContain(reference)
  expect(text).not.toContain(sources[3])
  expect(text).not.toContain('é'.repeat(1025))
  expect(f.raw()).toContain(sources[3])
  expect(f.raw()).toContain('é'.repeat(1025))
})
