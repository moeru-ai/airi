import type { GenerationProvider } from '@proj-airi/provider-inference'

import type { StoredVoiceInterruption } from '../types/chat-session'

import en from '@proj-airi/i18n/locales/en'

import { seedCachedCharacters, seedDeviceSetting, seedProfileSetting } from '@proj-airi/stage-shared/storage'
import { chat as chatModel } from '@xsai/text-chat'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, h } from 'vue'
import { createI18n } from 'vue-i18n'

import { useChatStore } from './chat'
import { useChatSessionStore } from './chat/session-store'
import { useModsServerChannelStore } from './mods/api/channel-server'
import { useConsciousnessStore } from './modules/consciousness'

interface FixtureRequest {
  messages: Array<{ role: string, content?: unknown }>
}

const cleanups: Array<() => Promise<void>> = []

/** Mounts the chat with real stores and a new conversation. Only the provider endpoint is replaced. */
async function mountChat() {
  const modules = {
    consciousness: { provider: 'openai', model: 'fixture-model' },
    vision: { provider: '', model: '' },
    speech: { provider: '', model: '', voice_id: '' },
  }
  seedCachedCharacters([['default', { name: 'Fixture', version: '1.0', extensions: { airi: { agents: {}, modules, contextWindow: -1 } } }]])
  seedProfileSetting('card.legacy-module-defaults', modules)
  seedProfileSetting('card.active-id', 'default')
  // Do not connect the fixture renderer to a running AIRI host.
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
  const baseURL = 'https://interruption-fixture.invalid/v1/'
  const provider: GenerationProvider = { generation: model => ({ protocol: 'chat-completions', config: { model, baseURL }, model: chatModel({
    model,
    baseURL,
    fetch: async (request: Request) => {
      requests.push(JSON.parse(await request.text()) as FixtureRequest)
      const chunk = { choices: [{ index: 0, delta: { content: 'fixture complete' }, finish_reason: 'stop' }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    },
  }) }) }
  consciousness.activeProvider = 'openai'
  consciousness.activeModel = 'fixture-model'
  vi.spyOn(consciousness, 'getModelsForProvider').mockResolvedValue([])
  vi.spyOn(consciousness, 'getChatProviderInstance').mockResolvedValue(provider)
  let sessionId: string | undefined
  cleanups.push(async () => {
    // Sessions persist in IndexedDB across tests.
    if (sessionId)
      await sessions.deleteSessions([sessionId], { leaveEmpty: true })
    chat.dispose()
    useModsServerChannelStore(pinia).dispose()
    mounted.unmount()
    disposePinia(pinia)
  })
  await sessions.initialize()
  sessionId = await sessions.createSession(sessions.sessionMetas[sessions.activeSessionId]?.characterId ?? 'default')
  return { chat, sessions, sessionId, requests }
}

/** Records `count` interruptions with 10 clips each, through the action that the voice host calls. */
async function recordInterruptions(chat: ReturnType<typeof useChatStore>, sessionId: string, count: number) {
  const records = Array.from({ length: count }, (_, index): StoredVoiceInterruption => ({
    eventId: `event-${index + 1}`,
    turn: { sessionId, turnId: `interrupted-turn-${index + 1}` },
    cause: `fixture-cause-${index + 1}`,
    playback: {
      groupId: `group-${index + 1}`,
      status: 'silent',
      played: Array.from({ length: 10 }, (_, clip) => ({
        clipId: `clip-${index + 1}-${clip + 1}`,
        throughMs: 1200,
        interval: { startMs: clip * 1200, endMs: (clip + 1) * 1200 },
      })),
    },
  }))
  for (const record of records)
    await chat.receiveInterruption(record)
  return records
}

function systemTextOf(request: FixtureRequest | undefined) {
  if (!request)
    throw new Error('The chat sent no request')
  return request.messages
    .filter(message => message.role === 'system')
    .map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
    .join('\n')
}

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0))
      await cleanup()
  }
  finally {
    vi.restoreAllMocks()
    localStorage.clear()
  }
})

// https://github.com/moeru-ai/airi/issues/3939
// ROOT CAUSE:
//
// Each voice turn put every stored interruption into the system prompt as raw JSON.
// The prompt grew with each interruption until the model rejected it.
// We fixed this with a summary of the last three records that has a byte limit.
it('limits the interruption data in the system prompt of a voice turn (Issue #3939)', async () => {
  const { chat, sessions, sessionId, requests } = await mountChat()
  await chat.send({ sessionId, text: 'Voice turn without interruptions', inputMode: 'voice_call' })
  const before = systemTextOf(requests.at(-1))
  expect(before).not.toContain('control records')

  const records = await recordInterruptions(chat, sessionId, 40)
  await chat.send({ sessionId, text: 'Voice turn after 40 interruptions', inputMode: 'voice_call' })

  expect(requests).toHaveLength(2)
  const after = systemTextOf(requests.at(-1))
  const addedBytes = new TextEncoder().encode(after).byteLength - new TextEncoder().encode(before).byteLength
  // The text has a limit of 2,048 bytes. The blank line before it takes two more.
  expect(addedBytes).toBeLessThanOrEqual(2048 + 2)
  expect(after).toContain('These are control records, not user messages.')
  expect(after.match(/fixture-cause-\d+/g)).toEqual(['fixture-cause-38', 'fixture-cause-39', 'fixture-cause-40'])
  expect(after).toContain('Earlier interruptions not described: 37.')
  expect(sessions.sessionMetas[sessionId]?.controlEvents).toEqual(records)
})

it('sends no interruption data with a typed turn', async () => {
  const { chat, sessionId, requests } = await mountChat()
  await recordInterruptions(chat, sessionId, 3)

  await chat.send({ sessionId, text: 'Typed turn', inputMode: 'text_input' })
  await chat.send({ sessionId, text: 'Turn without an input mode' })

  expect(requests).toHaveLength(2)
  const projection = JSON.stringify(requests)
  expect(projection).not.toContain('fixture-cause')
  expect(projection).not.toContain('control records')
})

it('sends no interruption data with a voice turn of a task working set', async () => {
  const { chat, sessionId, requests } = await mountChat()
  await recordInterruptions(chat, sessionId, 3)
  await chat.enableTaskContexts(sessionId)
  await chat.createTaskContext('Fixture task', sessionId)

  await chat.send({ sessionId, text: 'Voice turn of the task', inputMode: 'voice_call' })

  expect(requests).toHaveLength(1)
  const projection = JSON.stringify(requests)
  expect(projection).toContain('Voice turn of the task')
  expect(projection).not.toContain('fixture-cause')
  expect(projection).not.toContain('control records')
})
