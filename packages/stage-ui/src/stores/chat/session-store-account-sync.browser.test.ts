import type { ChatSessionRecord, ChatSessionsIndex } from '../../types/chat-session'

import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, toRaw } from 'vue'
import { createI18n } from 'vue-i18n'

import { accountSyncRepo } from '../../database/repos/account-sync.repo'
import { useAuthStore } from '../auth'
import { useAiriCardStore } from '../modules/airi-card'
import { useProfilesStore } from '../profiles'
import { useSyncPreferencesStore } from '../sync-preferences'

const repo = vi.hoisted(() => ({
  sessions: new Map<string, unknown>(),
  tombstones: [] as string[],
  outbox: [] as Array<{ messageId: string, sessionId: string }>,
}))
const flags = vi.hoisted(() => ({ accountSync: true }))
const wsClients = vi.hoisted(() => ({ created: 0 }))
const deleteCloudChatMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock('../../database/repos/chat-sessions.repo', () => ({
  chatSessionsRepo: {
    getIndex: vi.fn<() => Promise<ChatSessionsIndex | null>>().mockResolvedValue(null),
    saveIndex: vi.fn().mockResolvedValue(undefined),
    getSession: async (id: string) => structuredClone(repo.sessions.get(id)) ?? null,
    saveSession: async (id: string, record: ChatSessionRecord) => void repo.sessions.set(id, structuredClone(record)),
    deleteSession: async (id: string) => void repo.sessions.delete(id),
    releaseAssets: vi.fn().mockResolvedValue(undefined),
    getOutbox: async () => [...repo.outbox],
    enqueueOutbox: vi.fn().mockResolvedValue(undefined),
    dequeueOutbox: async (_userId: string, ids: string[]) => void (repo.outbox = repo.outbox.filter(entry => !ids.includes(entry.messageId))),
    updateOutboxEntries: vi.fn().mockResolvedValue(undefined),
    dropOutboxForSession: vi.fn().mockResolvedValue(undefined),
    getTombstones: async () => [...repo.tombstones],
    addTombstone: async (_userId: string, id: string) => void repo.tombstones.push(id),
    removeTombstones: async (_userId: string, ids: string[]) => void (repo.tombstones = repo.tombstones.filter(id => !ids.includes(id))),
  },
}))

vi.mock('../feature-flags', () => ({
  useFeatureFlagsStore: () => ({ isEnabled: (key: string) => key === 'account-sync' && flags.accountSync }),
}))

vi.mock('../../libs/product-signals', () => ({
  captureAnalyticsEvent: vi.fn(),
  enableAnalytics: vi.fn(() => false),
  getAnalytics: vi.fn(),
  getAnalyticsPrivacyPolicyUrl: vi.fn(),
  isAnalyticsAvailableInBuild: vi.fn(() => false),
}))

vi.mock('../../libs/auth-fetch', () => ({ authedFetch: vi.fn() }))
vi.mock('../../libs/server', () => ({ SERVER_URL: 'http://test', getCloudUrl: () => 'http://test-cloud' }))

vi.mock('../../libs/chat-sync', async importOriginal => ({
  ...await importOriginal<typeof import('../../libs/chat-sync')>(),
  createCloudChatMapper: () => ({
    listChats: vi.fn().mockResolvedValue([]),
    deleteChat: deleteCloudChatMock,
    updateChat: vi.fn().mockResolvedValue(undefined),
    createChat: vi.fn(),
  }),
  createChatWsClient: () => {
    wsClients.created += 1
    return { status: () => 'idle', connect: vi.fn(), disconnect: vi.fn(), destroy: vi.fn(), sendMessages: vi.fn(), pullMessages: vi.fn(), onNewMessages: () => () => {}, onStatusChange: () => () => {} }
  },
}))

const { useChatSessionStore } = await import('./session-store')

let pinia: ReturnType<typeof createPinia>
let app: ReturnType<typeof createApp>
let container: HTMLDivElement

async function signedInStore() {
  // The user chose at sign-in to sync the characters with their chats.
  useSyncPreferencesStore(pinia).choose({ characters: true, settings: true, secrets: false })
  useAuthStore(pinia).user = { id: 'owner', name: 'owner', email: 'user@example.com', emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) }
  // The deletion marks and the pending count belong to the account that the profile binds.
  await useProfilesStore(pinia).reconcileSignedInAccount({ accountId: 'owner' })
  const store = useChatSessionStore()
  await store.initialize()
  return store
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  localStorage.clear()
  repo.sessions.clear()
  repo.tombstones = []
  repo.outbox = []
  flags.accountSync = true
  wsClients.created = 0
  deleteCloudChatMock.mockClear()
  app = createApp(defineComponent({ setup() {
    useAuthStore()
    const cards = useAiriCardStore()
    cards.cards.set('default', {
      name: 'Test character',
      version: '1.0',
      extensions: { airi: { avatarModels: [], agents: {}, modules: {
        consciousness: { provider: '', model: '' },
        vision: { provider: '', model: '' },
        speech: { provider: '', model: '', voice_id: '' },
      } } },
    })
    cards.activeCardId = 'default'
    return () => h('div')
  } }))
  app.use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  container = document.createElement('div')
  document.body.append(container)
  app.mount(container)
})

afterEach(() => {
  app.unmount()
  container.remove()
})

describe('chat sessions with the account sync', () => {
  it('opens no socket of the sync from before, and counts a session that the account never got as waiting', async () => {
    const store = await signedInStore()

    expect(wsClients.created).toBe(0)
    // The first session of the character has no cloud chat yet.
    expect(store.accountSyncPending).toBe(1)
  })

  it('marks a session at each local save, and not at a write of the sync', async () => {
    const store = await signedInStore()
    const sessionId = store.activeSessionId
    await store.accountSyncHost.markPushed(sessionId, undefined, [])
    expect(store.accountSyncPending).toBe(0)
    expect(store.sessionMetas[sessionId].cloudChatId).toBe(sessionId)

    await store.commitUserMessage(sessionId, { id: 'u1', role: 'user', content: 'Hello', createdAt: 1000 })
    expect(store.sessionMetas[sessionId].syncDirty).toBe(1)
    await store.setSessionPinned(sessionId, true)
    expect(store.sessionMetas[sessionId].syncDirty).toBe(2)
    await store.renameSession(sessionId, 'Greetings')
    expect(store.sessionMetas[sessionId]).toMatchObject({ syncDirty: 3, title: 'Greetings' })
    // The account sync sends the title with the session. Nothing waits for the title request of the sync from before.
    expect(store.sessionMetas[sessionId].cloudTitlePending).toBeUndefined()

    const updatedAt = store.sessionMetas[sessionId].updatedAt
    await store.accountSyncHost.updateSession(sessionId, current => ({
      meta: { ...current!.meta, title: 'From another device' },
      messages: [...current!.messages, { id: 'a1', role: 'assistant', content: 'Hi', slices: [{ type: 'text', text: 'Hi' }], tool_results: [], createdAt: 2000 }],
    }))

    expect(store.sessionMetas[sessionId]).toMatchObject({ syncDirty: 3, title: 'From another device', updatedAt })
    expect(store.sessionMessages[sessionId].map(message => message.id)).toEqual(['u1', 'a1'])
    expect((repo.sessions.get(sessionId) as ChatSessionRecord).messages.map(message => message.id)).toEqual(['u1', 'a1'])
    // The row of the conversation list follows the new last message.
    expect(store.sessionMetas[sessionId].summary?.lastText).toBe('Hi')
  })

  it('clears the mark after a push only when the session did not change during the push', async () => {
    const store = await signedInStore()
    const sessionId = store.activeSessionId
    await store.commitUserMessage(sessionId, { id: 'u1', role: 'user', content: 'One', createdAt: 1000 })
    const revision = store.sessionMetas[sessionId].syncDirty

    await store.commitUserMessage(sessionId, { id: 'u2', role: 'user', content: 'Two', createdAt: 1100 })
    await store.accountSyncHost.markPushed(sessionId, revision, [])
    expect(store.sessionMetas[sessionId].syncDirty).toBe(2)

    await store.accountSyncHost.markPushed(sessionId, 2, [])
    expect(store.sessionMetas[sessionId].syncDirty).toBeUndefined()
    expect(store.accountSyncPending).toBe(0)
  })

  it('creates the session of another device in the index of its character, without a mark', async () => {
    const store = await signedInStore()

    await store.accountSyncHost.updateSession('remote-1', () => ({
      meta: { sessionId: 'remote-1', userId: 'owner', characterId: 'default', title: 'Kyoto', createdAt: 1000, updatedAt: 2000, cloudChatId: 'remote-1' },
      messages: [{ id: 'm1', role: 'user', content: 'Plan Kyoto', createdAt: 1000 }],
    }))

    expect(store.index?.characters.default.sessions['remote-1']).toMatchObject({ title: 'Kyoto', updatedAt: 2000 })
    expect(store.sessionMetas['remote-1'].syncDirty).toBeUndefined()
    expect(await store.accountSyncHost.readSession('remote-1')).toMatchObject({ messages: [{ id: 'm1' }] })

    // The session belongs to the profile, so a deletion from another device removes it.
    await store.accountSyncHost.removeSession('remote-1')
    expect(store.sessionMetas['remote-1']).toBeUndefined()
  })

  it('opens the first received chat of a background character, and keeps the window selection', async () => {
    const store = await signedInStore()
    const shown = store.activeSessionId
    const cards = useAiriCardStore(pinia)
    cards.cards.set('second', { ...cards.cards.get('default')!, name: 'Second character' })

    await store.accountSyncHost.updateSession('remote-2', () => ({
      meta: { sessionId: 'remote-2', userId: 'owner', characterId: 'second', title: 'Trip', createdAt: 1000, updatedAt: 2000, cloudChatId: 'remote-2' },
      messages: [{ id: 'm1', role: 'user', content: 'Hello', createdAt: 1000 }],
    }))

    expect(store.index?.characters.second.activeSessionId).toBe('remote-2')
    expect(store.activeSessionId).toBe(shown)
    // Routing to the character reuses the synced chat and creates no second conversation.
    expect(await store.ensureCharacterSession('second')).toBe('remote-2')
    expect(Object.values(store.sessionMetas).filter(meta => meta.characterId === 'second')).toHaveLength(1)
  })

  it('keeps the deletion of a chat for the account sync, also before its first push is confirmed, and none for a chat that the account deleted', async () => {
    const store = await signedInStore()
    const never = await store.createSession('default', { setActive: false })
    const synced = await store.createSession('default', { setActive: false })
    const remote = await store.createSession('default', { setActive: false })
    await store.accountSyncHost.markPushed(synced, undefined, [])
    await store.accountSyncHost.markPushed(remote, undefined, [])

    await store.deleteSessions([never, synced])
    await store.accountSyncHost.removeSession(remote)

    // The first push of `never` can be in flight, so its deletion waits too. The account ignores it for a chat that it never got.
    expect(await store.accountSyncHost.deletedChatIds('owner')).toEqual([never, synced])
    // The request of the sync from before is not sent.
    expect(deleteCloudChatMock).not.toHaveBeenCalled()
    expect(store.sessionMetas[remote]).toBeUndefined()
  })

  it('creates no replacement for the last chat of a character that another device deleted, unless this window shows it', async () => {
    const store = await signedInStore()
    const shown = store.activeSessionId
    const other = await store.createSession('default', { setActive: false, selectInWindow: false })
    await store.accountSyncHost.markPushed(shown, undefined, [])
    await store.accountSyncHost.markPushed(other, undefined, [])

    // The window shows `shown`. The deletion of `other` leaves one chat, so nothing is created.
    await store.accountSyncHost.removeSession(other)
    expect(Object.keys(store.sessionMetas)).toEqual([shown])

    // The window shows the removed chat, so it gets a new one to show.
    await store.accountSyncHost.removeSession(shown)
    expect(Object.keys(store.sessionMetas)).toHaveLength(1)
    expect(store.activeSessionId).not.toBe(shown)
  })

  it('creates no replacement in a window that shows another character', async () => {
    const store = await signedInStore()
    const cards = useAiriCardStore(pinia)
    cards.cards.set('second', { ...cards.cards.get('default')!, name: 'Second character' })
    const background = await store.createSession('second', { setActive: false, selectInWindow: false })
    await store.accountSyncHost.markPushed(background, undefined, [])

    await store.accountSyncHost.removeSession(background)

    expect(Object.values(store.sessionMetas).filter(meta => meta.characterId === 'second')).toEqual([])

    // A later routing to the character creates one conversation and reuses it.
    const first = await store.ensureCharacterSession('second')
    const second = await store.ensureCharacterSession('second')
    expect(second).toBe(first)
    expect(Object.values(store.sessionMetas).filter(meta => meta.characterId === 'second')).toHaveLength(1)
  })

  it('records a message that the user deleted, and nothing for a message that the sync removed', async () => {
    const store = await signedInStore()
    const sessionId = store.activeSessionId
    await store.storeMessage(sessionId, { id: 'm1', role: 'user', content: 'One', createdAt: 1000 })
    await store.storeMessage(sessionId, { id: 'm2', role: 'user', content: 'Two', createdAt: 1100 })

    await store.deleteMessage({ sessionId, messageId: 'm1' })
    expect(store.sessionMetas[sessionId].deletedMessageIds).toEqual(['m1'])

    await store.accountSyncHost.updateSession(sessionId, current => current && { meta: current.meta, messages: [] })
    expect(store.sessionMetas[sessionId].deletedMessageIds).toEqual(['m1'])

    await store.accountSyncHost.markPushed(sessionId, undefined, ['m1'])
    expect(store.sessionMetas[sessionId].deletedMessageIds).toBeUndefined()
  })

  it('keeps a provisional history cut out of the deletions until it settles', async () => {
    const store = await signedInStore()
    const sessionId = store.activeSessionId
    await store.storeMessage(sessionId, { id: 'm1', role: 'user', content: 'One', createdAt: 1000 })
    await store.storeMessage(sessionId, { id: 'm2', role: 'user', content: 'Two', createdAt: 1100 })
    const saved = store.getSessionMessages(sessionId).map(message => toRaw(message))

    // A retry that failed before acceptance restores the history. Its cut sends no deletion.
    await store.replaceSessionHistory(sessionId, saved.slice(0, 1), { provisional: true })
    expect(store.sessionMetas[sessionId]).toMatchObject({ provisionalDeletedMessageIds: ['m2'] })
    expect(store.sessionMetas[sessionId].deletedMessageIds).toBeUndefined()
    await store.replaceSessionHistory(sessionId, saved)
    await store.settleProvisionalDeletions(sessionId)
    expect(store.sessionMetas[sessionId].provisionalDeletedMessageIds).toBeUndefined()
    expect(store.sessionMetas[sessionId].deletedMessageIds).toBeUndefined()

    // An accepted retry keeps the cut, so it becomes a deletion.
    await store.replaceSessionHistory(sessionId, saved.slice(0, 1), { provisional: true })
    await store.settleProvisionalDeletions(sessionId)
    expect(store.sessionMetas[sessionId].provisionalDeletedMessageIds).toBeUndefined()
    expect(store.sessionMetas[sessionId].deletedMessageIds).toEqual(['m2'])
  })

  it('marks the sessions with unsent changes of the sync from before, and empties its outbox', async () => {
    const store = await signedInStore()
    const sessionId = store.activeSessionId
    await store.accountSyncHost.markPushed(sessionId, undefined, [])
    repo.outbox = [{ messageId: 'u1', sessionId }]

    await store.adoptUnsentChanges()

    expect(store.sessionMetas[sessionId].syncDirty).toBe(1)
    expect(repo.outbox).toEqual([])
  })

  it('compares each session of the sync from before once, at the first run of the account sync', async () => {
    const store = await signedInStore()
    const sessionId = store.activeSessionId
    const accountId = 'owner'
    await accountSyncRepo.clearChatStates(accountId)
    // The sync from before uploaded the session, and the account sync has no mark for it.
    await store.accountSyncHost.markPushed(sessionId, store.sessionMetas[sessionId].syncDirty, [])
    expect(store.sessionMetas[sessionId].syncDirty).toBeUndefined()

    await store.adoptUnsentChanges()
    expect(store.sessionMetas[sessionId].syncDirty).toBe(1)
    expect(await accountSyncRepo.hasAdoptedSessions(accountId)).toBe(true)

    // A later run marks nothing new.
    await store.accountSyncHost.markPushed(sessionId, 1, [])
    await store.adoptUnsentChanges()
    expect(store.sessionMetas[sessionId].syncDirty).toBeUndefined()
  })

  it('keeps the sync from before while the feature is off', async () => {
    flags.accountSync = false
    const store = await signedInStore()
    const sessionId = store.activeSessionId

    await store.commitUserMessage(sessionId, { id: 'u1', role: 'user', content: 'Hello', createdAt: 1000 })

    expect(wsClients.created).toBe(1)
    expect(store.sessionMetas[sessionId].syncDirty).toBeUndefined()
    expect(store.accountSyncPending).toBe(0)
  })

  it('clears cached chat hashes for one account without affecting other accounts', async () => {
    await accountSyncRepo.saveChatState('owner', 'c1', { chat: 'h1', messages: { m1: 'mh1' } })
    await accountSyncRepo.saveChatState('owner', 'c2', { chat: 'h2', messages: { m2: 'mh2' } })
    await accountSyncRepo.saveChatState('other', 'c1', { chat: 'h3', messages: { m3: 'mh3' } })

    await accountSyncRepo.clearChatStates('owner')

    expect(await accountSyncRepo.getChatState('owner', 'c1')).toEqual({ messages: {} })
    expect(await accountSyncRepo.getChatState('owner', 'c2')).toEqual({ messages: {} })
    expect(await accountSyncRepo.getChatState('other', 'c1')).toEqual({ chat: 'h3', messages: { m3: 'mh3' } })
    await accountSyncRepo.clearChatStates('other')
  })

  it('includes pending chat deletions in accountSyncPending until forgotten', async () => {
    const store = await signedInStore()
    const firstId = store.activeSessionId
    const secondId = await store.createSession('default', { setActive: false })
    await store.accountSyncHost.markPushed(firstId, store.sessionMetas[firstId].syncDirty, [])
    await store.accountSyncHost.markPushed(secondId, store.sessionMetas[secondId].syncDirty, [])
    expect(store.accountSyncPending).toBe(0)

    await store.deleteSession(secondId)
    expect(store.accountSyncPending).toBe(1)

    await store.accountSyncHost.forgetDeletedChats('owner', [secondId])
    expect(store.accountSyncPending).toBe(0)
  })
})
