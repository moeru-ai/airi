import type { GenerationProvider } from '@proj-airi/provider-inference'

import en from '@proj-airi/i18n/locales/en'

import { seedCachedCharacters, seedDeviceSetting, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { chat as chatModel } from '@xsai/text-chat'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { chatSessionsRepo } from '../database/repos/chat-sessions.repo'
import { storage } from '../database/storage'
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
const fixtureSessions = new Map<string, () => Promise<void>>()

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
  seedCachedCharacters([['default', { name: 'Exact-reference fixture', version: '1.0', extensions: { airi: { agents: {}, modules, contextWindow: -1 } } }]])
  seedProfileSetting('card.legacy-module-defaults', modules)
  seedProfileSetting('card.active-id', 'default')
  seedDeviceSetting('connection.websocket-url', 'ws://127.0.0.1:0/')

  const pinia = createPinia()
  const view = await render(stage, { global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] } })
  const chat = useChatStore(pinia)
  const sessions = useChatSessionStore(pinia)
  const consciousness = useConsciousnessStore(pinia)
  const requests: WireMessage[][] = []
  let reply = regularReply
  let waitBeforeReply: Promise<void> | undefined
  const provider: GenerationProvider = {
    generation: model => ({ protocol: 'chat-completions', config: { model, baseURL: 'https://task-evidence-fixture.invalid/v1/' }, model: chatModel({
      model,
      baseURL: 'https://task-evidence-fixture.invalid/v1/',
      fetch: async (request: Request) => {
        expect(request.url).toBe('https://task-evidence-fixture.invalid/v1/chat/completions')
        const body = JSON.parse(await request.text()) as { messages: WireMessage[] }
        requests.push(body.messages)
        await waitBeforeReply
        const chunk = { choices: [{ index: 0, delta: { content: reply }, finish_reason: 'stop' }] }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    }) }),
  }
  consciousness.activeProvider = modules.consciousness.provider
  consciousness.activeModel = modules.consciousness.model
  vi.spyOn(consciousness, 'getModelsForProvider').mockResolvedValue([])
  const getProvider = vi.spyOn(consciousness, 'getChatProviderInstance').mockResolvedValue(provider)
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
  if (!existingId || fixtureSessions.has(sessionId))
    fixtureSessions.set(sessionId, () => sessions.deleteSessions([sessionId], { leaveEmpty: true }))
  if (existingId)
    expect(await sessions.loadSession(existingId)).toBe(true)

  const history = () => sessions.getSessionMessages(sessionId)
  const raw = () => JSON.stringify(history())
  const wire = () => JSON.stringify(requests.at(-1))
  async function send(text: string, answer = regularReply, replyToMessageId?: string) {
    const before = requests.length
    reply = answer
    await chat.send({ sessionId, text, replyToMessageId })
    expect(requests).toHaveLength(before + 1)
    const assistant = history().findLast(message => message.role === 'assistant')
    expect(assistant?.id).toBeTruthy()
    return assistant!.id!
  }

  const holdReplies = (ready: Promise<void>) => {
    waitBeforeReply = ready
  }

  return { chat, sessions, sessionId, history, raw, requests, wire, send, dispose, getProvider, provider, holdReplies }
}

function explicitReferences(messages: WireMessage[]) {
  return messages.filter(message => String(JSON.stringify(message.content)).includes('Current exact task references'))
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  // https://github.com/moeru-ai/airi/actions/runs/49997772643/job/154116481873
  // ROOT CAUSE:
  // Clearing the sidecar left the enabled scope marker and its session in IndexedDB.
  try {
    for (const [sessionId, deleteSession] of fixtureSessions) {
      await deleteSession()
      expect(await chatSessionsRepo.getTaskScope(sessionId)).toBeNull()
    }
  }
  finally {
    fixtureSessions.clear()
    for (const dispose of cleanups)
      dispose()
    localStorage.clear()
  }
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

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4959023437
// ROOT CAUSE:
//
// Reply validation used the provider projection, which omits sources already in the exact block.
// Current pins now keep their reply IDs and point to the exact block by key.
it('links a reply to a current exact reference without copying its text into history (Issue #3853)', async () => {
  const f = await mountEvidenceChat()
  const { chat } = f
  await chat.enableTaskContexts()
  const a = await chat.createTaskContext('Release')
  const source = await f.send('Set the release seal.', aFirst)
  await chat.pinTaskEvidence('release seal', source)
  await f.send('Confirm this value.', regularReply, source)
  expect(f.history().findLast(message => message.role === 'user')?.replyToMessageId).toBe(source)
  expect(f.wire()).toContain('[Replying to: exact task reference release seal]')
  expect(f.wire().split(aFirst)).toHaveLength(2)

  await chat.createTaskContext('Other task')
  await f.send('Unrelated note.', regularReply, source)
  expect(f.history().findLast(message => message.role === 'user')?.replyToMessageId).toBeUndefined()
  expect(f.wire()).not.toContain(aFirst)
  expect(f.wire()).not.toContain('release seal')

  await chat.selectTaskContext(a)
  await chat.revokeTaskEvidence('release seal')
  await f.send('After revocation.')
  expect(f.wire()).not.toContain(aFirst)
  expect(f.wire()).not.toContain('[Replying to: exact task reference')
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

async function taskMarker(sessionId: string) {
  const marker = await chatSessionsRepo.getTaskScope(sessionId)
  expect(marker).toMatchObject({ version: 1, key: expect.stringContaining('airi.experimental.task-context.v1:') })
  return marker as { version: 1, key: string, enabled: boolean }
}

it('pauses a cold task if its local sidecar vanished, but never-enabled and explicitly disabled chats still work', async () => {
  let f = await mountEvidenceChat()
  const { sessionId } = f
  await f.send('Never-enabled control remains an ordinary chat.')
  expect(await chatSessionsRepo.getTaskScope(sessionId)).toBeNull()

  await f.chat.enableTaskContexts()
  await f.chat.createTaskContext('Selected task')
  await f.send('ONLY-SELECTED-TASK-7731')
  await f.chat.createTaskContext('Other task')
  await f.send('OTHER-TASK-MUST-NOT-BE-SENT-5142')
  await f.sessions.persistSessionMessages(sessionId)
  const authorRows = (fixture: typeof f) => fixture.history().filter(x => x.role === 'user' || x.role === 'assistant')
  const previous = JSON.stringify(authorRows(f))
  const marker = await taskMarker(sessionId)
  expect(marker.enabled).toBe(true)
  const previousSidecar = localStorage.getItem(marker.key)!
  expect(previousSidecar).not.toBeNull()
  f.dispose()
  localStorage.removeItem(marker.key)

  f = await mountEvidenceChat(sessionId)
  expect(JSON.stringify(authorRows(f))).toBe(previous)
  await expect.poll(() => f.chat.taskContexts.error).toBeTruthy()
  await expect(f.chat.send({ sessionId, text: 'Possibly missing scope; never send mixed history.' })).rejects.toThrow(/stored task working set is unavailable/i)
  expect(f.requests).toHaveLength(0)
  expect(JSON.stringify(authorRows(f))).toBe(previous)

  // Restore only our exact test fixture. The authoritative On marker never moved.
  localStorage.setItem(marker.key, previousSidecar)
  await f.send('Resume only the original selected task.')
  expect(f.wire()).toContain('OTHER-TASK-MUST-NOT-BE-SENT-5142')
  expect(f.wire()).not.toContain('ONLY-SELECTED-TASK-7731')

  await f.chat.disableTaskContexts()
  await f.sessions.persistSessionMessages(sessionId)
  expect((await taskMarker(sessionId)).enabled).toBe(false)
  f.dispose()
  localStorage.removeItem(marker.key)
  f = await mountEvidenceChat(sessionId)
  await f.send('The owner explicitly chose ordinary chat again.')
  expect(f.requests).toHaveLength(1)
  expect(f.wire()).toContain('OTHER-TASK-MUST-NOT-BE-SENT-5142')
  expect(f.wire()).toContain('ONLY-SELECTED-TASK-7731')
})

it('anchors verified legacy task memberships, rejects corrupted cold state, and allows an explicit Off recovery', async () => {
  let f = await mountEvidenceChat()
  const { sessionId } = f
  await f.chat.enableTaskContexts()
  await f.chat.createTaskContext('Existing v1 working set')
  await f.send('Keep this intact pre-marker fixture.')
  await f.sessions.persistSessionMessages(sessionId)
  const old = await taskMarker(sessionId)
  f.dispose()
  // A valid old installation can have the v1 sidecar but no durable send marker yet.
  await storage.removeItem(`local:chat/task-scope/${sessionId}`)

  f = await mountEvidenceChat(sessionId)
  expect(await chatSessionsRepo.getTaskScope(sessionId)).toBeNull()
  await f.send('A valid legacy scoped request learns its marker.')
  expect((await taskMarker(sessionId)).enabled).toBe(true)
  expect(f.wire()).toContain('Keep this intact pre-marker fixture.')
  await f.sessions.persistSessionMessages(sessionId)
  f.dispose()
  localStorage.setItem(old.key, '{broken scope record')

  f = await mountEvidenceChat(sessionId)
  await expect(f.chat.send({ sessionId, text: 'Corrupt sidecar must not become ordinary chat.' })).rejects.toThrow()
  expect(f.requests).toHaveLength(0)
  expect((await taskMarker(sessionId)).enabled).toBe(true)

  await f.chat.disableTaskContexts()
  expect((await taskMarker(sessionId)).enabled).toBe(false)
  await f.send('Only the explicit Off action returns to ordinary chat.')
  expect(f.wire()).toContain('Keep this intact pre-marker fixture.')
})

it('rechecks durable scope when another window enables it during ordinary provider preparation', async () => {
  const owner = await mountEvidenceChat()
  const { sessionId } = owner
  await owner.send('Raw history already stored independently of task scope.')
  await owner.sessions.persistSessionMessages(sessionId)
  const other = await mountEvidenceChat(sessionId)
  const preparing = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  other.getProvider.mockImplementationOnce(async () => {
    preparing.resolve()
    await resume.promise
    return other.provider
  })
  const turn = other.chat.send({ sessionId, text: 'Queued before the other window changed the durable scope.' })
  // Attach the assertion before releasing the provider so no promise can reject unhandled.
  const outcome = expect(turn).rejects.toThrow(/stored task working set is unavailable/i)
  try {
    await preparing.promise
    await owner.chat.enableTaskContexts()
    const marker = await taskMarker(sessionId)
    expect(marker.enabled).toBe(true)
    localStorage.removeItem(marker.key)
  }
  finally {
    resume.resolve()
  }
  await outcome
  expect(other.requests).toHaveLength(0)
})

// https://github.com/moeru-ai/airi/pull/3853#discussion_r4959201244
// ROOT CAUSE:
//
// The panel refreshed its durable marker only after successful sidecar writes.
// It now refreshes after either outcome so the owner can opt out without reloading.
it('shows recovery after the durable enable succeeds but the sidecar write fails (Issue #3853)', async () => {
  let f = await mountEvidenceChat()
  const { sessionId } = f
  await f.send('Stored before either scope store is changed.')
  await f.sessions.persistSessionMessages(sessionId)
  const originalSet = Storage.prototype.setItem
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key.startsWith('airi.experimental.task-context.v1:') && key.includes(sessionId))
      throw new DOMException('Fixture sidecar quota reached.', 'QuotaExceededError')
    Reflect.apply(originalSet, this, [key, value])
  })
  try {
    await expect(f.chat.enableTaskContexts()).rejects.toThrow('Fixture sidecar quota reached.')
  }
  finally {
    write.mockRestore()
  }

  const marker = await taskMarker(sessionId)
  expect(marker.enabled).toBe(true)
  expect(localStorage.getItem(marker.key)).toBeNull()
  await expect.poll(() => f.chat.taskContexts.enabled).toBe(true)
  expect(f.chat.taskContexts.error).toBeTruthy()
  f.dispose()
  f = await mountEvidenceChat(sessionId)
  await expect(f.chat.send({ sessionId, text: 'Do not fall open between storage commits.' })).rejects.toThrow(/stored task working set is unavailable/i)
  expect(f.requests).toHaveLength(0)
  await f.chat.disableTaskContexts()
  await expect.poll(() => f.chat.taskContexts.enabled).toBe(false)
  await f.send('Ordinary after confirmed opt-out.')
})

it('does not enable working sets in another window while an ordinary wire request is unsettled', async () => {
  const ordinary = await mountEvidenceChat()
  const { sessionId } = ordinary
  const other = await mountEvidenceChat(sessionId)
  const finish = Promise.withResolvers<void>()
  ordinary.holdReplies(finish.promise)
  const turn = ordinary.chat.send({ sessionId, text: 'An ordinary request already left for the provider.' })
  try {
    await expect.poll(() => ordinary.requests.length).toBe(1)
    await expect(other.chat.enableTaskContexts()).rejects.toThrow(/wait.*active request/i)
    expect(await chatSessionsRepo.getTaskScope(sessionId)).toBeNull()
  }
  finally {
    finish.resolve()
    await turn
  }
  await other.chat.enableTaskContexts()
  expect((await taskMarker(sessionId)).enabled).toBe(true)
})
