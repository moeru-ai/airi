import type { ChatSessionMeta, ChatSessionRecord, ChatSessionsIndex } from '../../types/chat-session'

import { registerProfileReloadHandler } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'

import { chatAssetsRepo } from '../../database/repos/chat-assets.repo'
import { chatSessionsRepo } from '../../database/repos/chat-sessions.repo'
import { authedFetch } from '../../libs/auth-fetch'
import { readChatAsset, storeChatAsset } from '../../libs/chat-assets'
import { cloudImageThumbnails } from '../../libs/chat-sync/image-thumbnail'
import { useAuthStore } from '../auth'
import { useAiriCardStore } from '../modules/airi-card'
import { useProfilesStore } from '../profiles'

let pinia: ReturnType<typeof createPinia>

// Change real store state while storage and network calls remain external test boundaries.
const userIdRef = computed({
  get: () => useAuthStore(pinia).userId,
  set: (id: string) => {
    const auth = useAuthStore(pinia)
    if (id === 'local') {
      auth.user = null
      auth.session = null
      return
    }
    auth.user = { id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) }
    auth.session = { id: `session-${id}`, userId: id, token: `token-${id}`, expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(0), updatedAt: new Date(0) }
  },
})
const activeCardIdRef = computed({
  get: () => useAiriCardStore(pinia).activeCardId,
  set: (id: string) => { useAiriCardStore(pinia).activeCardId = id },
})
const systemPromptRef = computed({
  get: () => useAiriCardStore(pinia).systemPrompt,
  set: (prompt: string) => {
    const card = useAiriCardStore(pinia).getCard('default')
    if (!card)
      throw new Error('Missing test character')
    card.systemPrompt = prompt
  },
})

const getIndexMock = vi.fn<(uid: string) => Promise<ChatSessionsIndex | null>>()
const saveIndexMock = vi.fn<(idx: ChatSessionsIndex) => Promise<void>>()
const getSessionMock = vi.fn<(id: string) => Promise<ChatSessionRecord | null>>()
const saveSessionMock = vi.fn<(id: string, rec: ChatSessionRecord) => Promise<void>>()
const deleteSessionRepoMock = vi.fn<(id: string) => Promise<void>>()
const releaseAssetsMock = vi.fn<(id: string, ids: Iterable<string>) => Promise<void>>()
const getOutboxMock = vi.fn<(uid: string) => Promise<import('../../database/repos/chat-sessions.repo').ChatSendOutboxEntry[]>>()
const dropOutboxForSessionMock = vi.fn<(uid: string, id: string) => Promise<void>>()
const getTombstonesMock = vi.fn<(uid: string) => Promise<string[]>>()
const removeTombstonesMock = vi.fn<(uid: string, ids: string[]) => Promise<void>>()
const addTombstoneMock = vi.fn<(uid: string, id: string) => Promise<void>>()
const deleteCloudChatMock = vi.fn<(id: string) => Promise<void>>()
const listChatsMock = vi.fn()
const updateChatMock = vi.fn()
const pullMessagesMock = vi.fn()
const connectCloudWsMock = vi.fn()
const destroyCloudWsMock = vi.fn()
const sendMessagesMock = vi.fn().mockResolvedValue({ ok: true })
let cloudWsStatus: 'idle' | 'open' = 'idle'
let cloudStatusListener: ((status: 'idle' | 'open') => void) | undefined

vi.mock('../../database/repos/chat-sessions.repo', () => ({
  chatSessionsRepo: {
    getIndex: (uid: string) => getIndexMock(uid),
    saveIndex: (idx: ChatSessionsIndex) => saveIndexMock(idx),
    getSession: (id: string) => getSessionMock(id),
    saveSession: (id: string, rec: ChatSessionRecord) => saveSessionMock(id, rec),
    deleteSession: (id: string) => deleteSessionRepoMock(id),
    releaseAssets: (id: string, ids: Iterable<string>) => releaseAssetsMock(id, ids),
    getOutbox: (uid: string) => getOutboxMock(uid),
    enqueueOutbox: vi.fn().mockResolvedValue(undefined),
    dequeueOutbox: vi.fn().mockResolvedValue(undefined),
    updateOutboxEntries: vi.fn().mockResolvedValue(undefined),
    dropOutboxForSession: (uid: string, id: string) => dropOutboxForSessionMock(uid, id),
    getTombstones: (uid: string) => getTombstonesMock(uid),
    addTombstone: (uid: string, id: string) => addTombstoneMock(uid, id),
    removeTombstones: (uid: string, ids: string[]) => removeTombstonesMock(uid, ids),
  },
}))

vi.mock('../../libs/auth', () => ({
  getAuthToken: vi.fn().mockResolvedValue('test-token'),
  triggerSignIn: vi.fn(),
}))

vi.mock('../../libs/auth-fetch', () => ({
  authedFetch: vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) }),
}))

vi.mock('../../libs/server', () => ({
  SERVER_URL: 'http://test',
  getCloudUrl: () => 'http://test-cloud',
}))

// Keep reconciliation and message merging real. Only cloud HTTP and WebSocket adapters are replaced.
vi.mock('../../libs/chat-sync', async importOriginal => ({
  ...await importOriginal<typeof import('../../libs/chat-sync')>(),
  createCloudChatMapper: () => ({
    listChats: () => listChatsMock(),
    deleteChat: (id: string) => deleteCloudChatMock(id),
    updateChat: (id: string, updates: { title: string }) => updateChatMock(id, updates),
    createChat: async (options: { id: string, title?: string }) => ({ id: options.id, type: 'bot', title: options.title ?? null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }),
  }),
  createChatWsClient: () => ({
    status: () => cloudWsStatus,
    connect: connectCloudWsMock,
    disconnect: vi.fn(),
    destroy: destroyCloudWsMock,
    sendMessages: sendMessagesMock,
    pullMessages: (...args: unknown[]) => pullMessagesMock(...args),
    onNewMessages: () => () => {},
    onStatusChange: (listener: (status: 'idle' | 'open') => void) => {
      cloudStatusListener = listener
      return () => {}
    },
  }),
}))

const { useChatSessionStore } = await import('./session-store')
let app: ReturnType<typeof createApp>
let container: HTMLDivElement

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  localStorage.clear()
  app = createApp(defineComponent({ setup() {
    useAuthStore()
    useAiriCardStore().cards.set('default', {
      name: 'Test character',
      version: '1.0',
      extensions: { airi: { avatarModels: [], agents: {}, modules: {
        consciousness: { provider: '', model: '' },
        vision: { provider: '', model: '' },
        speech: { provider: '', model: '', voice_id: '' },
      } } },
    })
    return () => h('div')
  } }))
  app.use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  container = document.createElement('div')
  document.body.append(container)
  app.mount(container)
  userIdRef.value = 'local'
  activeCardIdRef.value = 'default'
  systemPromptRef.value = ''

  getIndexMock.mockReset().mockResolvedValue(null)
  saveIndexMock.mockReset().mockResolvedValue(undefined)
  getSessionMock.mockReset().mockResolvedValue(null)
  saveSessionMock.mockReset().mockResolvedValue(undefined)
  deleteSessionRepoMock.mockReset().mockResolvedValue(undefined)
  releaseAssetsMock.mockReset().mockResolvedValue(undefined)
  getOutboxMock.mockReset().mockResolvedValue([])
  dropOutboxForSessionMock.mockReset().mockResolvedValue(undefined)
  getTombstonesMock.mockReset().mockResolvedValue([])
  removeTombstonesMock.mockReset().mockResolvedValue(undefined)
  addTombstoneMock.mockReset().mockResolvedValue(undefined)
  deleteCloudChatMock.mockReset().mockResolvedValue(undefined)
  listChatsMock.mockReset().mockResolvedValue([])
  updateChatMock.mockReset().mockResolvedValue({ id: '', type: 'bot', title: null, createdAt: '', updatedAt: '' })
  pullMessagesMock.mockReset().mockResolvedValue({ messages: [], seq: 0 })
  connectCloudWsMock.mockReset()
  destroyCloudWsMock.mockReset()
  sendMessagesMock.mockClear()
  cloudWsStatus = 'idle'
  cloudStatusListener = undefined
})

afterEach(() => {
  registerProfileReloadHandler(null)
  app.unmount()
  container.remove()
  disposePinia(pinia)
  localStorage.clear()
})

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++)
    await Promise.resolve()
}

describe('chat-session-store · profile-isolated auth lifecycle', () => {
  it('keeps the profile sessions visible offline and tears down cloud sync on sign-out', async () => {
    const sessionMeta: ChatSessionMeta = {
      sessionId: 'sess-A',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const profileIndex: ChatSessionsIndex = {
      userId: 'profile',
      characters: {
        default: {
          activeSessionId: 'sess-A',
          sessions: { 'sess-A': sessionMeta },
        },
      },
    }
    getIndexMock.mockResolvedValue(profileIndex)
    getSessionMock.mockResolvedValue({
      meta: sessionMeta,
      messages: [{ id: 'm1', role: 'user', content: 'Hello offline' }],
    })

    userIdRef.value = 'A'
    const store = useChatSessionStore()
    await store.initialize()

    expect(getIndexMock).toHaveBeenCalledWith('profile')
    expect(store.index?.userId).toBe('profile')
    expect(store.activeSessionId).toBe('sess-A')
    expect(connectCloudWsMock).toHaveBeenCalledOnce()

    cloudWsStatus = 'open'
    cloudStatusListener?.('open')
    await vi.waitFor(() => expect(store.cloudSyncReady).toBe(true))

    userIdRef.value = 'local'
    await nextTick()
    await flushMicrotasks()

    await vi.waitFor(() => expect(destroyCloudWsMock).toHaveBeenCalledOnce())
    expect(store.cloudSyncReady).toBe(false)
    expect(store.activeSessionId).toBe('sess-A')
    expect(store.index?.userId).toBe('profile')
    expect(store.sessionMetas['sess-A']).toBeDefined()
    expect(store.getSessionMessages('sess-A').map(message => message.id)).toEqual(['m1'])
    expect(getIndexMock).not.toHaveBeenCalledWith('local')
  })

  it('blocks account B cloud sync and triggers a profile reload when signing into another account on a bound profile', async () => {
    const reloadHandler = vi.fn()
    registerProfileReloadHandler(reloadHandler)

    const sessionMeta: ChatSessionMeta = {
      sessionId: 'sess-A',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const profileIndex: ChatSessionsIndex = {
      userId: 'profile',
      characters: {
        default: {
          activeSessionId: 'sess-A',
          sessions: { 'sess-A': sessionMeta },
        },
      },
    }
    getIndexMock.mockResolvedValue(profileIndex)
    getSessionMock.mockResolvedValue({ meta: sessionMeta, messages: [] })

    userIdRef.value = 'A'
    const profilesStore = useProfilesStore()
    const store = useChatSessionStore()
    await store.initialize()
    await vi.waitFor(() => expect(profilesStore.activeProfile.boundAccountId).toBe('A'))

    expect(getIndexMock).toHaveBeenCalledWith('profile')
    expect(connectCloudWsMock).toHaveBeenCalledOnce()
    expect(reloadHandler).not.toHaveBeenCalled()

    userIdRef.value = 'B'
    await nextTick()
    await flushMicrotasks()

    await vi.waitFor(() => expect(reloadHandler).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(destroyCloudWsMock).toHaveBeenCalledOnce())
    expect(profilesStore.canSyncAccount('B')).toBe(false)
    expect(connectCloudWsMock).toHaveBeenCalledOnce()
    expect(store.sessionMetas['sess-A']).toBeDefined()
    expect(getIndexMock).not.toHaveBeenCalledWith('B')
  })
})

describe('chat-session-store · another active Pinia', () => {
  // ROOT CAUSE:
  // After an await, the store called its own actions through the global active Pinia.
  // Any action of another Pinia changes that global, so the store used a destroyed Pinia and threw "Pinia destroyed".
  it('loads the selected session after another Pinia became active during initialize', async () => {
    const meta: ChatSessionMeta = { sessionId: 'sess-A', userId: 'profile', characterId: 'default', createdAt: 1, updatedAt: 1 }
    let resolveIndex: ((index: ChatSessionsIndex) => void) | undefined
    getIndexMock.mockImplementation(() => new Promise((resolve) => {
      resolveIndex = resolve
    }))
    getSessionMock.mockResolvedValue({ meta, messages: [] })

    userIdRef.value = 'A'
    const store = useChatSessionStore()
    const initPromise = store.initialize()
    await flushMicrotasks()
    expect(resolveIndex).toBeDefined()

    const other = createPinia()
    disposePinia(other)
    setActivePinia(other)
    resolveIndex!({ userId: 'profile', characters: { default: { activeSessionId: 'sess-A', sessions: { 'sess-A': meta } } } })
    await initPromise

    expect(getIndexMock).toHaveBeenCalledWith('profile')
    expect(store.activeSessionId).toBe('sess-A')
    expect(getSessionMock).toHaveBeenCalledWith('sess-A')
  })
})

describe('chat-session-store · loadSession vs concurrent deleteSession', () => {
  // ROOT CAUSE: Deleting a session during IndexedDB loading could restore its old record. loadSession now checks whether the session still exists after reading storage.
  it('does not resurrect a session deleted while loadSession was awaiting IDB', async () => {
    const meta: ChatSessionMeta = {
      sessionId: 'sess-1',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }

    let resolveGet: ((rec: ChatSessionRecord | null) => void) | undefined
    getSessionMock.mockImplementation((id: string) => {
      if (id === 'sess-1') {
        return new Promise<ChatSessionRecord | null>((resolve) => {
          resolveGet = resolve
        })
      }
      return Promise.resolve(null)
    })

    userIdRef.value = 'local'
    const store = useChatSessionStore()

    // Inject sess-1 into sessionMetas without going through createSession
    // (which would also pre-mark it loaded and short-circuit our test).
    store.applyRemoteSnapshot({
      activeSessionId: '',
      sessionMessages: {},
      sessionMetas: { 'sess-1': meta },
      index: null,
    })
    expect(store.sessionMetas['sess-1']).toBeDefined()

    // Start loadSession (don't await). getSession is now pending.
    const loadPromise = store.loadSession('sess-1')
    await flushMicrotasks()
    expect(resolveGet).toBeDefined()

    // Delete the session. In-memory clear is synchronous; IDB delete enqueues.
    await store.deleteSession('sess-1')
    expect(store.sessionMetas['sess-1']).toBeUndefined()

    // Resolve getSession with the stale stored record.
    resolveGet!({ meta, messages: [{ role: 'user', content: 'hi', id: 'm1' }] })
    await loadPromise
    await flushMicrotasks()

    // Without the fix, sess-1 reappears here.
    expect(store.sessionMetas['sess-1']).toBeUndefined()
  })
})

describe('chat-session-store · deletion and hydration failures', () => {
  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743502031
  it('persists the fallback without changing the leader selection when a follower deletes its active session for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Session selection is window-local, so the synchronized leader can be on
    // A while the persisted index still points to B. Deleting B returned A but
    // left the persisted index empty, so the next startup created a blank chat.
    const sessionA: ChatSessionMeta = {
      sessionId: 'session-a',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const sessionB: ChatSessionMeta = {
      sessionId: 'session-b',
      userId: 'profile',
      characterId: 'default',
      createdAt: 2,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'session-a',
      sessionMessages: { 'session-a': [], 'session-b': [] },
      sessionMetas: { 'session-a': sessionA, 'session-b': sessionB },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-b',
            sessions: { 'session-a': sessionA, 'session-b': sessionB },
          },
        },
      },
    })

    await store.deleteSession('session-b')

    expect(store.activeSessionId).toBe('session-a')
    expect(store.getSnapshot().index?.characters.default?.activeSessionId).toBe('session-a')
    expect(store.sessionMetas['session-b']).toBeUndefined()
    expect(saveIndexMock).toHaveBeenLastCalledWith(expect.objectContaining({
      characters: expect.objectContaining({
        default: expect.objectContaining({ activeSessionId: 'session-a' }),
      }),
    }))
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743309237
  it('persists a replacement fallback without changing an unrelated leader selection for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // When a follower deleted the final session for one character, the leader
    // created a replacement with local activation disabled. The replacement
    // was indexed but the persisted character active ID stayed empty, so the
    // next initialization created another blank conversation.
    const leaderSession: ChatSessionMeta = {
      sessionId: 'leader-session',
      userId: 'profile',
      characterId: 'other-character',
      createdAt: 1,
      updatedAt: 1,
    }
    const deletedSession: ChatSessionMeta = {
      sessionId: 'deleted-session',
      userId: 'profile',
      characterId: 'default',
      createdAt: 2,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'leader-session',
      sessionMessages: { 'leader-session': [], 'deleted-session': [] },
      sessionMetas: { 'leader-session': leaderSession, 'deleted-session': deletedSession },
      index: {
        userId: 'profile',
        characters: {
          'other-character': {
            activeSessionId: 'leader-session',
            sessions: { 'leader-session': leaderSession },
          },
          'default': {
            activeSessionId: 'deleted-session',
            sessions: { 'deleted-session': deletedSession },
          },
        },
      },
    })

    await store.deleteSession('deleted-session')
    const snapshot = store.getSnapshot()
    const [replacementSessionId] = Object.keys(snapshot.index?.characters.default?.sessions ?? {})
    expect(replacementSessionId).toBeDefined()
    if (!replacementSessionId)
      throw new Error('Expected deletion to create a replacement session')

    expect(store.activeSessionId).toBe('leader-session')
    expect(snapshot.index?.characters.default?.activeSessionId).toBe(replacementSessionId)
    expect(snapshot.index?.characters.default?.sessions[replacementSessionId]).toBeDefined()
    expect(saveIndexMock).toHaveBeenLastCalledWith(expect.objectContaining({
      characters: expect.objectContaining({
        default: expect.objectContaining({ activeSessionId: replacementSessionId }),
      }),
    }))
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3628917803
  it('keeps deleted session generations invalid for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Deletion previously removed the generation entry. A send captured at
    // generation zero could then read the deleted session as generation zero
    // again and continue appending messages after the chat was gone.
    const meta: ChatSessionMeta = {
      sessionId: 'sess-1',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'sess-1',
      sessionMessages: { 'sess-1': [] },
      sessionMetas: { 'sess-1': meta },
      index: null,
    })

    expect(store.getSessionGeneration('sess-1')).toBe(0)

    await store.deleteSession('sess-1')

    expect(store.getSessionGeneration('sess-1')).toBe(1)
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3628003766
  it('reports hydration failure and permits a later retry for Issue #2085', async () => {
    const meta: ChatSessionMeta = {
      sessionId: 'sess-1',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    getSessionMock
      .mockRejectedValueOnce(new Error('IndexedDB read failed'))
      .mockResolvedValueOnce(null)

    userIdRef.value = 'local'
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: '',
      sessionMessages: {},
      sessionMetas: { 'sess-1': meta },
      index: null,
    })

    await expect(store.loadSession('sess-1')).resolves.toBe(false)
    await expect(store.loadSession('sess-1')).resolves.toBe(true)

    expect(getSessionMock).toHaveBeenCalledTimes(2)
  })
})

describe('chat-session-store · cloud placeholder hydration', () => {
  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743502032
  it('retries cloud hydration when the reconcile pull for an adopted placeholder fails for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Reconcile creates a system-only placeholder before its first cloud pull.
    // If that pull fails, loadSession sees the message-map entry and marks the
    // placeholder as loaded. Selecting the chat then skips every later pull.
    const localMeta: ChatSessionMeta = {
      sessionId: 'local-session',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const remoteChat = {
      id: 'remote-session',
      type: 'bot' as const,
      title: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      // A chat with no character member stays on the server, so the chat names its character.
      members: [{ memberType: 'character' as const, characterId: 'default' }],
    }
    userIdRef.value = 'cloud-user'
    getIndexMock.mockResolvedValue({
      userId: 'profile',
      characters: {
        default: {
          activeSessionId: localMeta.sessionId,
          sessions: { [localMeta.sessionId]: localMeta },
        },
      },
    })
    getSessionMock.mockImplementation((sessionId) => {
      if (sessionId === remoteChat.id) {
        return Promise.resolve({
          meta: {
            sessionId: remoteChat.id,
            userId: 'profile',
            characterId: 'default',
            createdAt: Date.parse(remoteChat.createdAt),
            updatedAt: Date.parse(remoteChat.updatedAt),
            cloudChatId: remoteChat.id,
          },
          messages: [],
        })
      }
      return Promise.resolve({ meta: localMeta, messages: [] })
    })
    listChatsMock.mockResolvedValue([remoteChat])
    let remoteAttempts = 0
    pullMessagesMock.mockImplementation(async ({ chatId }: { chatId: string }) => {
      if (chatId === remoteChat.id && ++remoteAttempts === 1)
        throw new Error('temporary cloud failure')
      return { messages: [], seq: 0 }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = useChatSessionStore()
    await store.initialize()
    expect(cloudStatusListener).toBeDefined()

    cloudWsStatus = 'open'
    cloudStatusListener?.('open')
    await vi.waitFor(() => {
      expect(store.cloudSyncReady).toBe(true)
    })
    expect(pullMessagesMock.mock.calls.filter(([request]) => request.chatId === remoteChat.id)).toHaveLength(1)

    await store.setActiveSession(remoteChat.id)

    expect(pullMessagesMock.mock.calls.filter(([request]) => request.chatId === remoteChat.id)).toHaveLength(2)
  })
})

describe('chat-session-store · cloud reconciliation', () => {
  function remoteChat(title: string | null) {
    return {
      id: 'cloud-session',
      type: 'bot' as const,
      title,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      members: [],
    }
  }

  async function reconcileWith(meta: ChatSessionMeta, remote: ReturnType<typeof remoteChat> | null, messages: ChatSessionRecord['messages'] = []) {
    userIdRef.value = 'cloud-user'
    getIndexMock.mockResolvedValue({
      userId: 'profile',
      characters: {
        default: {
          activeSessionId: meta.sessionId,
          sessions: { [meta.sessionId]: meta },
        },
      },
    })
    getSessionMock.mockResolvedValue({ meta, messages })
    listChatsMock.mockResolvedValue(remote ? [remote] : [])

    const store = useChatSessionStore()
    await store.initialize()
    cloudWsStatus = 'open'
    cloudStatusListener?.('open')
    await vi.waitFor(() => expect(store.cloudSyncReady).toBe(true))
    return store
  }

  it('applies a remote title to an already-mapped local session', async () => {
    const meta: ChatSessionMeta = {
      sessionId: 'cloud-session',
      userId: 'profile',
      characterId: 'default',
      title: 'Old title',
      cloudChatId: 'cloud-session',
      createdAt: 1,
      updatedAt: 1,
    }

    const store = await reconcileWith(meta, remoteChat('Renamed elsewhere'))

    expect(store.sessionMetas[meta.sessionId].title).toBe('Renamed elsewhere')
  })

  it('retries a failed title update on the next reconciliation', async () => {
    const meta: ChatSessionMeta = {
      sessionId: 'cloud-session',
      userId: 'profile',
      characterId: 'default',
      title: 'Desired title',
      cloudTitlePending: 'Desired title',
      cloudChatId: 'cloud-session',
      createdAt: 1,
      updatedAt: 1,
    }
    updateChatMock
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ id: 'cloud-session', type: 'bot', title: 'Desired title', createdAt: '', updatedAt: '' })
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = await reconcileWith(meta, remoteChat('Old title'))
    expect(store.sessionMetas[meta.sessionId].cloudTitlePending).toBe('Desired title')

    cloudStatusListener?.('open')
    await vi.waitFor(() => expect(store.sessionMetas[meta.sessionId].cloudTitlePending).toBeUndefined())
    expect(updateChatMock).toHaveBeenCalledTimes(2)
    expect(updateChatMock).toHaveBeenLastCalledWith('cloud-session', { title: 'Desired title' })
  })

  it.each(['', 'caption'])('queues an offline image with caption "%s" when its chat first syncs', async (caption) => {
    const ref = 'airi-asset:test-image'
    const meta = { sessionId: 'cloud-session', userId: 'profile', characterId: 'default', createdAt: 1, updatedAt: 1 }
    await reconcileWith(meta, null, [{
      id: 'offline-image',
      role: 'user',
      content: [{ type: 'text', text: caption }, { type: 'image_url', image_url: { url: ref } }],
    }])

    expect(chatSessionsRepo.enqueueOutbox).toHaveBeenCalledWith('cloud-user', expect.objectContaining({
      messageId: 'offline-image',
      content: caption,
      imageRefs: [ref],
    }))
  })

  it('delivers an edited offline caption and its attachment when a mapped chat reconnects', async () => {
    const meta = { sessionId: 'cloud-session', userId: 'profile', characterId: 'default', cloudChatId: 'cloud-session', createdAt: 1, updatedAt: 1 }
    const attachment = { id: 'attachment-1', mimeType: 'image/png', size: 4 }
    const ref = await storeChatAsset(new TextEncoder().encode('test'), attachment.mimeType, meta.sessionId)
    const entry = {
      sessionId: meta.sessionId,
      cloudChatId: meta.cloudChatId,
      messageId: 'image',
      role: 'user' as const,
      content: 'Monday',
      attachments: [{ id: attachment.id, ref }],
      replyToMessageId: 'question',
      attempts: 0,
      queuedAt: 1,
    }
    getOutboxMock.mockResolvedValue([entry])
    const authFetchMock = vi.mocked(authedFetch)
    const authFetchDefault = authFetchMock.getMockImplementation()!
    authFetchMock.mockImplementation((request, init) => String(request).endsWith('/api/v1/attachments')
      ? Promise.resolve(Response.json({ attachment, upload: null }))
      : authFetchDefault(request, init))
    try {
      await reconcileWith(meta, remoteChat(null))
      expect(sendMessagesMock).toHaveBeenCalledExactlyOnceWith({
        chatId: meta.cloudChatId,
        messages: [{ id: entry.messageId, role: 'user', content: 'Monday', mediaIds: [attachment.id], replyToMessageId: 'question' }],
      })
      expect(chatSessionsRepo.dequeueOutbox).toHaveBeenCalledWith('cloud-user', [entry.messageId])
    }
    finally {
      authFetchMock.mockImplementation(authFetchDefault)
      await chatAssetsRepo.releaseOwner(meta.sessionId)
    }
  })

  it('sends text in the same session when an image upload fails', async () => {
    const meta = { sessionId: 'cloud-session', userId: 'profile', characterId: 'default', cloudChatId: 'cloud-session', createdAt: 1, updatedAt: 1 }
    const entry = { sessionId: meta.sessionId, role: 'user' as const, attempts: 0 }
    getOutboxMock.mockResolvedValue([
      { ...entry, messageId: 'image', content: 'caption', attachments: [{ id: 'attachment-1', ref: 'airi-asset:missing-image' }], queuedAt: 1 },
      { ...entry, messageId: 'text', content: 'hello', queuedAt: 2 },
    ])

    await reconcileWith(meta, remoteChat(null))

    expect(sendMessagesMock).toHaveBeenCalledWith({
      chatId: meta.cloudChatId,
      messages: [{ id: 'text', role: 'user', content: 'hello', mediaIds: [], replyToMessageId: undefined }],
    })
    expect(chatSessionsRepo.dequeueOutbox).toHaveBeenCalledWith('cloud-user', ['text'])
    expect(chatSessionsRepo.updateOutboxEntries).toHaveBeenCalledWith('cloud-user', [
      { messageId: 'image', attempts: 1, lastError: expect.stringContaining('Chat asset is missing') },
    ])
  })

  it('shows the message and preview in memory while the original is still downloading', async () => {
    const meta = { sessionId: 'cloud-session', userId: 'profile', characterId: 'default', cloudChatId: 'cloud-session', createdAt: 1, updatedAt: 1 }
    const attachment = {
      id: 'attachment-1',
      mimeType: 'image/png',
      size: 4,
      thumbnail: { hash: 'HikOLYh4eXepiHecd/d3eoaAdwh4', width: 640, height: 480 },
    }
    const sha256 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
    const originalUrl = 'https://objects.example.com/original'
    const message = {
      id: 'message-1',
      chatId: meta.cloudChatId,
      senderId: 'cloud-user',
      role: 'user',
      seq: 1,
      content: 'look',
      createdAt: 1,
      updatedAt: 1,
      attachments: [attachment],
    }
    const original = Promise.withResolvers<Response>()
    pullMessagesMock.mockResolvedValue({ messages: [message], seq: 1 })
    const authFetchMock = vi.mocked(authedFetch)
    const authFetchDefault = authFetchMock.getMockImplementation()!
    authFetchMock.mockImplementation((request, init) => String(request).endsWith('/attachments/attachment-1/download')
      ? Promise.resolve(Response.json({ attachment, sha256, url: originalUrl }))
      : authFetchDefault(request, init))
    const fetchUnmocked = globalThis.fetch
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((request, init) => {
      if (request === originalUrl)
        return original.promise
      return fetchUnmocked(request, init)
    })
    try {
      const store = await reconcileWith(meta, remoteChat(null))
      const restoredMessage = () => store.getSessionMessages(meta.sessionId).find(entry => entry.id === message.id)
      expect(restoredMessage()).toMatchObject({ content: 'look' })
      expect(cloudImageThumbnails.get(message.id)).toEqual([attachment.thumbnail])
      expect(store.sessionMetas[meta.sessionId]?.cloudMaxSeq).toBeUndefined()

      original.resolve(new Response('test'))
      const assetRef = `airi-asset:${sha256}`
      await vi.waitFor(() => expect(restoredMessage()?.content).toEqual([
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: assetRef } },
      ]))
      expect(store.sessionMetas[meta.sessionId]?.cloudMaxSeq).toBe(1)
      expect((await readChatAsset(assetRef)).owners).toContain(meta.sessionId)
      expect(fetchMock.mock.calls.filter(([request]) => request === originalUrl)).toHaveLength(1)
    }
    finally {
      original.resolve(new Response(null, { status: 500 }))
      authFetchMock.mockImplementation(authFetchDefault)
      fetchMock.mockRestore()
      await chatAssetsRepo.releaseOwner(meta.sessionId)
    }
  })

  it('includes a pending title when an unmapped session is created', async () => {
    const meta: ChatSessionMeta = {
      sessionId: 'cloud-session',
      userId: 'profile',
      characterId: 'default',
      title: 'Offline title',
      cloudTitlePending: 'Offline title',
      createdAt: 1,
      updatedAt: 1,
    }

    const store = await reconcileWith(meta, null)

    expect(store.sessionMetas[meta.sessionId].cloudChatId).toBe(meta.sessionId)
    expect(store.sessionMetas[meta.sessionId].cloudTitlePending).toBeUndefined()
    expect(store.sessionMetas[meta.sessionId].title).toBe('Offline title')
  })
})

describe('chat-session-store · cloud character membership', () => {
  function remoteChatOf(id: string, characterId: string) {
    return {
      id,
      type: 'bot' as const,
      title: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      members: [
        { memberType: 'user' as const, characterId: null },
        { memberType: 'character' as const, characterId },
      ],
    }
  }

  async function reconcile() {
    const store = useChatSessionStore()
    await store.initialize()
    cloudWsStatus = 'open'
    cloudStatusListener?.('open')
    await vi.waitFor(() => {
      expect(store.cloudSyncReady).toBe(true)
    })
    return store
  }

  it('puts a received chat under the character of its member, also when the device does not have that character', async () => {
    const localMeta: ChatSessionMeta = { sessionId: 'local-session', userId: 'profile', characterId: 'default', createdAt: 1, updatedAt: 1, cloudChatId: 'local-session' }
    userIdRef.value = 'cloud-user'
    getIndexMock.mockResolvedValue({
      userId: 'profile',
      characters: { default: { activeSessionId: localMeta.sessionId, sessions: { [localMeta.sessionId]: localMeta } } },
    })
    getSessionMock.mockResolvedValue({ meta: localMeta, messages: [] })
    listChatsMock.mockResolvedValue([remoteChatOf('local-session', 'default'), remoteChatOf('luna-session', 'luna')])

    const store = await reconcile()

    expect(store.sessionMetas['luna-session'].characterId).toBe('luna')
    const savedIndex = saveIndexMock.mock.calls.at(-1)![0]
    expect(Object.keys(savedIndex.characters.luna.sessions)).toEqual(['luna-session'])
    expect(Object.keys(savedIndex.characters.default.sessions)).toEqual(['local-session'])
  })

  it('moves a session from default to the character of its remote chat and keeps its messages', async () => {
    // ROOT CAUSE:
    //
    // The chat list did not include the members, so the adopt step put every
    // received chat under `default`. Those sessions stay under `default`.
    //
    // We fixed this by a comparison with the character member of the remote
    // chat during each reconcile.
    const misfiled: ChatSessionMeta = { sessionId: 'misfiled', userId: 'profile', characterId: 'default', createdAt: 1, updatedAt: 1, cloudChatId: 'misfiled' }
    const kept: ChatSessionMeta = { sessionId: 'kept', userId: 'profile', characterId: 'default', createdAt: 2, updatedAt: 2, cloudChatId: 'kept' }
    const misfiledMessages: ChatSessionRecord['messages'] = [{ id: 'message-1', role: 'user', content: 'Hello Luna' }]
    userIdRef.value = 'cloud-user'
    getIndexMock.mockResolvedValue({
      userId: 'profile',
      characters: { default: { activeSessionId: kept.sessionId, sessions: { misfiled, kept } } },
    })
    getSessionMock.mockImplementation(sessionId => Promise.resolve(sessionId === 'misfiled'
      ? { meta: misfiled, messages: misfiledMessages }
      : { meta: kept, messages: [] }))
    listChatsMock.mockResolvedValue([remoteChatOf('misfiled', 'luna'), remoteChatOf('kept', 'default')])

    const store = await reconcile()

    expect(store.sessionMetas.misfiled.characterId).toBe('luna')
    expect(store.sessionMetas.kept.characterId).toBe('default')
    expect(saveSessionMock).toHaveBeenCalledWith('misfiled', {
      meta: { ...misfiled, characterId: 'luna' },
      messages: misfiledMessages,
    })
    const savedIndex = saveIndexMock.mock.calls.at(-1)![0]
    expect(Object.keys(savedIndex.characters.luna.sessions)).toEqual(['misfiled'])
    expect(Object.keys(savedIndex.characters.default.sessions)).toEqual(['kept'])
    expect(savedIndex.characters.default.activeSessionId).toBe('kept')
  })

  it('selects another session for the previous character when its active session moves', async () => {
    const misfiled: ChatSessionMeta = { sessionId: 'misfiled', userId: 'profile', characterId: 'default', createdAt: 1, updatedAt: 1, cloudChatId: 'misfiled' }
    const kept: ChatSessionMeta = { sessionId: 'kept', userId: 'profile', characterId: 'default', createdAt: 2, updatedAt: 2, cloudChatId: 'kept' }
    userIdRef.value = 'cloud-user'
    getIndexMock.mockResolvedValue({
      userId: 'profile',
      characters: { default: { activeSessionId: misfiled.sessionId, sessions: { misfiled, kept } } },
    })
    getSessionMock.mockImplementation(sessionId => Promise.resolve({ meta: sessionId === 'misfiled' ? misfiled : kept, messages: [] }))
    listChatsMock.mockResolvedValue([remoteChatOf('misfiled', 'luna'), remoteChatOf('kept', 'default')])

    await reconcile()

    const savedIndex = saveIndexMock.mock.calls.at(-1)![0]
    expect(savedIndex.characters.default.activeSessionId).toBe('kept')
  })
})

describe('chat-session-store · cloud deletion', () => {
  it('tombstones an unmapped cloud session before an in-flight create can finish', async () => {
    // ROOT CAUSE:
    //
    // A newly created cloud session can be deleted before POST /chats binds
    // its cloud id. Without a tombstone for the deterministic session id, the
    // completed remote create is adopted again by the next reconcile.
    userIdRef.value = 'cloud-user'
    const deleted: ChatSessionMeta = {
      sessionId: 'pending-cloud-session',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const survivor: ChatSessionMeta = {
      sessionId: 'surviving-session',
      userId: 'profile',
      characterId: 'default',
      createdAt: 2,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'surviving-session',
      sessionMessages: { 'pending-cloud-session': [], 'surviving-session': [] },
      sessionMetas: { 'pending-cloud-session': deleted, 'surviving-session': survivor },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'pending-cloud-session',
            sessions: { 'pending-cloud-session': deleted, 'surviving-session': survivor },
          },
        },
      },
    })

    await store.deleteSession('pending-cloud-session')

    expect(addTombstoneMock).toHaveBeenCalledWith('cloud-user', 'pending-cloud-session')
    expect(deleteCloudChatMock).not.toHaveBeenCalled()
  })
})

describe('chat-session-store · synchronized data actions', () => {
  it('keeps synchronized session data when a follower receives authenticated user state', async () => {
    // ROOT CAUSE: A follower cleared shared sessions after receiving auth state. The identity watcher now calls a synchronized action that retains matching session data.
    const session: ChatSessionMeta = {
      sessionId: 'session-a',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'session-a',
      sessionMessages: {
        'session-a': [{ id: 'message-a', role: 'user', content: 'Keep this message' }],
      },
      sessionMetas: { 'session-a': session },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-a',
            sessions: { 'session-a': session },
          },
        },
      },
    })
    await nextTick()
    await flushMicrotasks()
    const messageIdsBeforeAuthHydration = store.sessionMessages['session-a'].map(message => message.id)
    const metaBeforeAuthHydration = { ...store.sessionMetas['session-a'] }

    userIdRef.value = 'cloud-user'
    await nextTick()
    await flushMicrotasks()

    expect(store.sessionMessages['session-a'].map(message => message.id)).toEqual(messageIdsBeforeAuthHydration)
    expect(store.sessionMetas['session-a']).toEqual(metaBeforeAuthHydration)
    expect(store.activeSessionId).toBe('session-a')
    expect(store.index?.userId).toBe('profile')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743242525
  it('initializes a new window selection from the synchronized index for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // `ready` was synchronized while selection was not. A joining window saw
    // the leader's ready flag, skipped initialization, and remained on an
    // empty local selection.
    const session: ChatSessionMeta = {
      sessionId: 'session-b',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const store = useChatSessionStore()
    store.$patch({
      sessionMessages: { 'session-b': [{ id: 'system', role: 'system', content: 'prompt' }] },
      sessionMetas: { 'session-b': session },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-b',
            sessions: { 'session-b': session },
          },
        },
      },
    })

    expect(store.$state).not.toHaveProperty('ready')
    expect(store.activeSessionId).toBe('')

    await store.initialize()

    expect(store.activeSessionId).toBe('session-b')
    expect(store.isReady).toBe(true)
    expect(getSessionMock).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/2595
  it('keeps the window-local selection when a synchronized index snapshot arrives for Issue #2595', async () => {
    // ROOT CAUSE: Shared index updates restored the previous selection after message submission. Window selection now changes only through explicit navigation or lifecycle transitions.
    const previousSession: ChatSessionMeta = {
      sessionId: 'session-previous',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const newSession: ChatSessionMeta = {
      sessionId: 'session-new',
      userId: 'profile',
      characterId: 'default',
      createdAt: 2,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.$patch({
      sessionMessages: {
        'session-previous': [{ id: 'system-previous', role: 'system', content: 'prompt' }],
        'session-new': [{ id: 'system-new', role: 'system', content: 'prompt' }],
      },
      sessionMetas: {
        'session-previous': previousSession,
        'session-new': newSession,
      },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-previous',
            sessions: {
              'session-previous': previousSession,
              'session-new': newSession,
            },
          },
        },
      },
    })
    await store.initialize()
    await store.setActiveSession('session-new')

    store.index = store.getSnapshot().index
    await nextTick()

    expect(store.activeSessionId).toBe('session-new')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743242529
  it('trusts synchronized messages instead of merging a stale follower IDB record for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Follower hydration read its own older IndexedDB record and mutated the
    // fully synchronized store, allowing that stale snapshot to overwrite the
    // leader's newer messages or resurrect a deleted session.
    const session: ChatSessionMeta = {
      sessionId: 'session-b',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 2,
    }
    getSessionMock.mockResolvedValue({
      meta: { ...session, updatedAt: 1 },
      messages: [{ id: 'stale', role: 'user', content: 'stale follower data' }],
    })
    const store = useChatSessionStore()
    store.$patch({
      sessionMessages: {
        'session-b': [{ id: 'current', role: 'assistant', content: 'leader data', slices: [], tool_results: [] }],
      },
      sessionMetas: { 'session-b': session },
    })

    await expect(store.loadSession('session-b')).resolves.toBe(true)

    expect(getSessionMock).not.toHaveBeenCalled()
    expect(store.getSessionMessagesIfLoaded('session-b')?.map(message => message.id)).toEqual(['current'])
  })

  it('refreshes an already loaded session from IndexedDB for a completed remote stream', async () => {
    const session: ChatSessionMeta = {
      sessionId: 'session-b',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'session-b',
      sessionMessages: { 'session-b': [{ id: 'system', role: 'system', content: 'prompt' }] },
      sessionMetas: { 'session-b': session },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-b',
            sessions: { 'session-b': session },
          },
        },
      },
    })
    getSessionMock.mockResolvedValue({
      meta: session,
      messages: [
        { id: 'system', role: 'system', content: 'prompt' },
        { id: 'assistant', role: 'assistant', content: 'complete answer', slices: [], tool_results: [] },
      ],
    })

    await expect(store.refreshSession('session-b')).resolves.toBe(true)

    expect(getSessionMock).toHaveBeenCalledWith('session-b')
    expect(store.getSessionMessages('session-b').map(message => message.id)).toEqual(['system', 'assistant'])
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743121862
  it('moves a follower away from a session removed by another window for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Synchronized deletion removed B's metadata, but activeSessionId is
    // intentionally window-local. A follower that also selected B therefore
    // kept an invalid selection until it manually chose another session.
    const sessionA: ChatSessionMeta = {
      sessionId: 'session-a',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const sessionB: ChatSessionMeta = {
      sessionId: 'session-b',
      userId: 'profile',
      characterId: 'default',
      createdAt: 2,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'session-b',
      sessionMessages: { 'session-a': [], 'session-b': [] },
      sessionMetas: { 'session-a': sessionA, 'session-b': sessionB },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-a',
            sessions: { 'session-a': sessionA, 'session-b': sessionB },
          },
        },
      },
    })
    await nextTick()

    store.applyRemoteSnapshot({
      activeSessionId: 'session-b',
      sessionMessages: { 'session-a': [] },
      sessionMetas: { 'session-a': sessionA },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-a',
            sessions: { 'session-a': sessionA },
          },
        },
      },
    })
    await nextTick()

    expect(store.activeSessionId).toBe('session-a')
  })

  // https://github.com/moeru-ai/airi/pull/2086#discussion_r3743221033
  it('waits for the leader replacement when every window loses its last session for Issue #2085', async () => {
    // ROOT CAUSE:
    //
    // Every follower independently created a replacement when synchronized
    // deletion temporarily left no metadata. Multiple windows could therefore
    // turn one deletion into several empty chats before state converged.
    const removedSession: ChatSessionMeta = {
      sessionId: 'session-b',
      userId: 'profile',
      characterId: 'default',
      createdAt: 1,
      updatedAt: 1,
    }
    const replacementSession: ChatSessionMeta = {
      sessionId: 'session-c',
      userId: 'profile',
      characterId: 'default',
      createdAt: 2,
      updatedAt: 2,
    }
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'session-b',
      sessionMessages: { 'session-b': [] },
      sessionMetas: { 'session-b': removedSession },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-b',
            sessions: { 'session-b': removedSession },
          },
        },
      },
    })
    await nextTick()
    saveSessionMock.mockClear()

    store.applyRemoteSnapshot({
      activeSessionId: 'session-b',
      sessionMessages: {},
      sessionMetas: {},
      index: { userId: 'profile', characters: {} },
    })
    await nextTick()

    expect(saveSessionMock).not.toHaveBeenCalled()
    expect(store.activeSessionId).toBe('session-b')

    store.applyRemoteSnapshot({
      activeSessionId: 'session-b',
      sessionMessages: { 'session-c': [] },
      sessionMetas: { 'session-c': replacementSession },
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'session-c',
            sessions: { 'session-c': replacementSession },
          },
        },
      },
    })
    await nextTick()

    expect(store.activeSessionId).toBe('session-c')
  })

  it('deletes a message by its stable id from the specified session', async () => {
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'session-1',
      sessionMessages: {
        'session-1': [
          { id: 'keep', role: 'user', content: 'keep' },
          { id: 'delete', role: 'assistant', content: 'delete', slices: [], tool_results: [] },
        ],
      },
      sessionMetas: {},
    })

    await store.deleteMessage({
      sessionId: 'session-1',
      messageId: 'delete',
    })

    expect(store.getSessionMessages('session-1').map(message => message.id)).toEqual(['keep'])
  })

  it('releases the assets of a deleted message that no other message references', async () => {
    const store = useChatSessionStore()
    const recording = (id: string) => ({ type: 'input_audio' as const, input_audio: { data: `airi-asset:${id}`, format: 'wav' as const } })
    store.applyRemoteSnapshot({
      activeSessionId: 'session-1',
      sessionMessages: {
        'session-1': [
          { id: 'keep', role: 'user', content: [recording('shared')] },
          { id: 'delete', role: 'user', content: [recording('shared'), recording('only-here'), { type: 'image_url', image_url: { url: 'airi-asset:image' } }] },
        ],
      },
      sessionMetas: {},
    })

    await store.deleteMessage({ sessionId: 'session-1', messageId: 'delete' })

    expect(releaseAssetsMock).toHaveBeenCalledTimes(1)
    expect([...releaseAssetsMock.mock.calls[0][1]].sort()).toEqual(['image', 'only-here'])
    expect(releaseAssetsMock.mock.calls[0][0]).toBe('session-1')
  })

  it('keeps window-local selection out of synchronized and persisted session state', async () => {
    const store = useChatSessionStore()
    store.applyRemoteSnapshot({
      activeSessionId: 'persisted-session',
      index: {
        userId: 'profile',
        characters: {
          default: {
            activeSessionId: 'persisted-session',
            sessions: {},
          },
        },
      },
      sessionMessages: {
        'window-local-session': [{ id: 'system', role: 'system', content: 'prompt' }],
      },
      sessionMetas: {},
    })

    await store.setActiveSession('window-local-session')

    expect(store.activeSessionId).toBe('window-local-session')
    expect(store.$state).not.toHaveProperty('activeSessionId')
    expect(store.getSnapshot().index?.characters.default?.activeSessionId).toBe('persisted-session')
  })
})
