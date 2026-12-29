import type { Session, User } from 'better-auth'
import type { SyncedPiniaRuntime } from 'pinia-plugin-synced'

import { PiniaColada } from '@pinia/colada'
import { getProfileSettingValue, PROFILE_CHAT_SCOPE_ID } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'

import { chatSessionsRepo } from '../../database/repos/chat-sessions.repo'
import { memoryRepo } from '../../database/repos/memory.repo'
import { trashRepo } from '../../database/repos/trash.repo'
import { storage } from '../../database/storage'
import { useAuthStore } from '../auth'
import { useSyncPreferencesStore } from '../sync-preferences'
import { useAiriCardStore } from './airi-card'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ locale: { value: 'en' }, t: (key: string) => key }),
}))

const runtimes: SyncedPiniaRuntime[] = []
const piniaInstances: ReturnType<typeof createPinia>[] = []

function createContext(runtime: SyncedPiniaRuntime) {
  const pinia = createPinia()
  runtimes.push(runtime)
  pinia.use(runtime.plugin)
  createApp({}).use(pinia).use(PiniaColada)
  setActivePinia(pinia)
  piniaInstances.push(pinia)
  // Cloud sync is off by default. Most of these tests exercise the sync
  // itself, so turn it on for this window the same way a user would.
  useSyncPreferencesStore(pinia).setEnabled('characters', true)
  return { pinia, auth: useAuthStore(pinia), cards: useAiriCardStore(pinia) }
}

interface ServerDocument {
  revision: number
  deletedAt: string | null
  fields: Map<string, { revision: number, value: unknown }>
  /** Every field row the server ever wrote for this document, current and past. */
  history: Array<{ revision: number, key: string, value: unknown }>
}

/**
 * A server that stores each pushed field and counts the requests. It is a
 * network boundary. The conflict rules belong to the server tests.
 */
function createFakeCardServer() {
  const documents = new Map<string, ServerDocument>()
  const requests = { list: 0, push: 0, remove: 0 }
  /** The cards that the server refuses, as it does when the account has no room left. */
  const refusing = new Set<string>()

  function toWire() {
    return {
      documents: [...documents].map(([id, document]) => ({
        id,
        revision: document.revision,
        deletedAt: document.deletedAt,
        fields: document.deletedAt ? [] : [...document.fields].map(([key, field]) => ({ key, ...field })),
      })),
    }
  }

  const fetchCards = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const basePath = '/api/v1/character-cards'
    const parts = url.pathname.slice(url.pathname.indexOf(basePath) + basePath.length).replace(/^\/+/, '').split('/').filter(Boolean).map(decodeURIComponent)

    if (parts.length >= 2 && parts[1] === 'history') {
      requests.list += 1
      const document = documents.get(parts[0])
      if (!document)
        return new Response(null, { status: 404 })

      if (parts.length === 3) {
        const revision = Number(parts[2])
        if (revision > document.revision || !document.history.some(entry => entry.revision === revision))
          return new Response(null, { status: 404 })
        const atRevision = new Map<string, unknown>()
        for (const entry of document.history) {
          if (entry.revision <= revision)
            atRevision.set(entry.key, entry.value)
        }
        const fields = [...atRevision].filter(([, value]) => value !== null).map(([key, value]) => ({ key, value }))
        return Response.json({ revision, at: new Date(0).toISOString(), fields })
      }

      const revisions = [...new Set(document.history.map(entry => entry.revision))].sort((a, b) => b - a)
      const history = revisions.map(revision => ({
        revision,
        at: new Date(0).toISOString(),
        changed: document.history.filter(entry => entry.revision === revision && entry.value !== null).map(entry => entry.key),
        removed: document.history.filter(entry => entry.revision === revision && entry.value === null).map(entry => entry.key),
      }))
      return Response.json({ history })
    }

    const id = parts[0] ?? ''

    if (init?.method === 'PUT') {
      requests.push += 1
      if (refusing.has(id))
        return new Response(null, { status: 413, statusText: 'Payload Too Large' })
      const { fields } = JSON.parse(String(init.body)) as { fields: Array<{ key: string, value?: unknown, removed?: true }> }
      const document: ServerDocument = documents.get(id) ?? { revision: 0, deletedAt: null, fields: new Map(), history: [] }
      document.revision += 1
      document.deletedAt = null
      for (const field of fields) {
        // A removed part has no value. The history records it as `null`.
        if (field.removed) {
          document.fields.delete(field.key)
          document.history.push({ revision: document.revision, key: field.key, value: null })
          continue
        }
        document.fields.set(field.key, { revision: document.revision, value: field.value })
        document.history.push({ revision: document.revision, key: field.key, value: field.value })
      }
      documents.set(id, document)
      return Response.json({ document: toWire().documents.find(candidate => candidate.id === id), conflicts: [] })
    }

    if (init?.method === 'DELETE') {
      requests.remove += 1
      const document = documents.get(id)
      if (!document || document.revision !== Number(url.searchParams.get('revision')))
        return new Response(null, { status: 409 })
      document.revision += 1
      document.deletedAt = new Date(0).toISOString()
      return new Response(null, { status: 204 })
    }

    requests.list += 1
    return Response.json(toWire())
  })

  return {
    documents,
    requests,
    refusing,
    fetchCards,
    /** Stores a card as another device would. */
    seed(id: string, fields: Record<string, unknown>) {
      documents.set(id, {
        revision: 1,
        deletedAt: null,
        fields: new Map(Object.entries(fields).map(([key, value]) => [key, { revision: 1, value }])),
        history: Object.entries(fields).map(([key, value]) => ({ revision: 1, key, value })),
      })
    },
  }
}

/** The stubbed global fetch also catches unrelated requests, such as the feature-flags policy fetch. */
function cardRequestsOf(fetchCards: { mock: { calls: unknown[][] } }) {
  return fetchCards.mock.calls.filter(call => String(call[0]).includes('/character-cards'))
}

const accountId = () => `account-${crypto.randomUUID()}`

function signIn(auth: ReturnType<typeof useAuthStore>, id: string) {
  const user: User = { id, name: 'Alice', email: 'alice@example.com', emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) }
  const session: Session = { id: `session-${id}`, userId: id, token: 'test-token', expiresAt: new Date('2099-01-01'), createdAt: new Date(0), updatedAt: new Date(0) }
  auth.$patch({ user, session })
}

describe('card synchronization across windows', () => {
  let server: ReturnType<typeof createFakeCardServer>
  /** The card stores of the leader windows that the current test opened. */
  const leaders: Array<ReturnType<typeof useAiriCardStore>> = []

  beforeEach(() => {
    localStorage.clear()
    server = createFakeCardServer()
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(server.fetchCards))
  })

  // ROOT CAUSE:
  //
  // A leader run that outlived its test used the fetch stub of the next test.
  //
  // We fixed this by waiting for the active run of each leader before teardown.
  afterEach(async () => {
    // End the test sessions before disposing their stores. Auth and card
    // watchers can still have work queued from the last replicated update.
    for (const pinia of piniaInstances)
      useAuthStore(pinia).$patch({ user: null, session: null })
    await nextTick()

    // A call during a run returns that run, so this waits for its last request.
    await Promise.allSettled(leaders.splice(0).map(cards => cards.synchronizeCards()))
    for (const runtime of runtimes.splice(0))
      runtime.dispose()
    for (const pinia of piniaInstances.splice(0))
      disposePinia(pinia)
    setActivePinia(undefined)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
    // The starter card tests write chats and memory, which the first run of an account reads.
    await storage.clear('memory')
    await storage.clear('local:chat')
  })

  async function createWindows() {
    const namespace = `card-sync-${crypto.randomUUID()}`
    const onError = vi.fn()
    const leaderRuntime = createSyncedPiniaPlugin({ namespace, leadership: 'leader-only', onError })
    const leader = createContext(leaderRuntime)
    leaders.push(leader.cards)
    await expect.poll(() => leaderRuntime.isLeader()).toBe(true)
    await leader.cards.initialize()

    const followerRuntime = createSyncedPiniaPlugin({ namespace, leadership: 'follower-only', onError })
    const follower = createContext(followerRuntime)
    await expect.poll(() => follower.cards.activeCard).toBeDefined()

    return { leader, follower, onError }
  }

  it('permits a local purge without loading account cards on an unbound profile', async () => {
    const { leader } = await createWindows()
    expect(await leader.cards.canPurgeCard('removed')).toBe(true)
    expect(cardRequestsOf(server.fetchCards)).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/3895
  // ROOT CAUSE:
  // `completeSignIn` replaces the token before the session request updates the account.
  // Card history, restores, synchronization and purge now check the same verified session.
  it('sends nothing while a new sign-in has no verified user', async () => {
    const { leader, onError } = await createWindows()
    signIn(leader.auth, accountId())
    await expect.poll(() => server.requests.list).toBeGreaterThan(0)
    await leader.cards.synchronizeCards()
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      return url.includes('/get-session') ? new Promise<Response>(() => {}) : server.fetchCards(input, init)
    }))
    const pushesBefore = server.requests.push

    // The session answer never arrives, so the runtime rejects this call during teardown.
    void leader.auth.completeSignIn({ accessToken: 'token-b', refreshToken: 'refresh-b', idToken: 'id-b', clientId: 'client', expiresIn: 3600 }).catch(() => {})
    await expect.poll(() => leader.auth.isSessionVerified).toBe(false)
    expect(await leader.cards.canPurgeCard('removed')).toBe(false)
    const readsBefore = server.requests.list
    expect(await leader.cards.cardHistory('removed')).toBeNull()
    expect(await leader.cards.restoreCardVersion('removed', 1)).toBe(false)
    expect(server.requests.list).toBe(readsBefore)
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0', description: 'Calm' }, 'scratch')
    await leader.cards.synchronizeCards()

    expect(server.requests.push).toBe(pushesBefore)
    expect(server.documents.has(cardId)).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it('sends a card that a follower added to the server', async () => {
    const { leader, follower, onError } = await createWindows()
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)

    const cardId = await follower.cards.addCard({ name: 'Luna', version: '1.0.0', description: 'Calm' }, 'scratch')

    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Luna')
    expect(onError).not.toHaveBeenCalled()
  })

  // A new device creates a starter card before the user signs in. An account that already
  // has characters must not get a second copy of the starter character from it.
  describe('the starter card on the first run of an account', () => {
    it('gives way to the cards of the account', async () => {
      const { leader, follower, onError } = await createWindows()
      const starterCardId = leader.cards.activeCardId
      server.seed('luna', { '/name': 'Luna', '/version': '1.0.0' })

      signIn(leader.auth, accountId())

      await expect.poll(() => leader.cards.cards.has(starterCardId), { timeout: 8000 }).toBe(false)
      expect([...leader.cards.cards.keys()]).toEqual(['luna'])
      expect(leader.cards.activeCardId).toBe('luna')
      await expect.poll(() => follower.cards.activeCardId).toBe('luna')
      expect(server.documents.has(starterCardId)).toBe(false)
      expect(onError).not.toHaveBeenCalled()
    })

    // Found in the review of https://github.com/moeru-ai/airi/pull/3702
    it('gives way to the cards of the account after a first run that failed during the upload', async () => {
      const { leader, onError } = await createWindows()
      const starterCardId = leader.cards.activeCardId
      const ownCardId = await leader.cards.addCard({ name: 'Mira', version: '1.0.0', description: 'Bright' }, 'scratch')
      server.seed('luna', { '/name': 'Luna', '/version': '1.0.0' })
      // The first run saves the cards of the account, then the upload of the own card fails once.
      let failedUploads = 0
      vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        if (init?.method === 'PUT' && url.includes(ownCardId) && failedUploads === 0) {
          failedUploads += 1
          return Promise.resolve(new Response(null, { status: 503 }))
        }
        return server.fetchCards(input, init)
      }))

      signIn(leader.auth, accountId())
      await expect.poll(() => failedUploads, { timeout: 8000 }).toBe(1)
      await leader.cards.synchronizeCards()

      await expect.poll(() => server.documents.get(ownCardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Mira')
      expect(leader.cards.cards.has(starterCardId)).toBe(false)
      expect(server.documents.has(starterCardId)).toBe(false)
      expect(onError).not.toHaveBeenCalled()
    })

    // Found in the review of https://github.com/moeru-ai/airi/pull/3702
    it('keeps a starter card that an earlier run uploaded before another upload failed', async () => {
      const { leader, onError } = await createWindows()
      const starterCardId = leader.cards.activeCardId
      const ownCardId = await leader.cards.addCard({ name: 'Mira', version: '1.0.0', description: 'Bright' }, 'scratch')
      // The account has no cards. The first run uploads the starter card, then the upload of the own card fails once.
      let failedUploads = 0
      vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        if (init?.method === 'PUT' && url.includes(ownCardId) && failedUploads === 0) {
          failedUploads += 1
          return Promise.resolve(new Response(null, { status: 503 }))
        }
        return server.fetchCards(input, init)
      }))

      signIn(leader.auth, accountId())
      await expect.poll(() => failedUploads, { timeout: 8000 }).toBe(1)
      await leader.cards.synchronizeCards()

      await expect.poll(() => server.documents.get(ownCardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Mira')
      expect(leader.cards.cards.has(starterCardId)).toBe(true)
      expect(server.documents.get(starterCardId)?.deletedAt).toBeNull()
      expect(onError).not.toHaveBeenCalled()
    })

    it('uploads a starter card that the user edited', async () => {
      const { leader } = await createWindows()
      const starterCardId = leader.cards.activeCardId
      await leader.cards.updateCard(starterCardId, { ...leader.cards.activeCard!, description: 'My own persona' })
      server.seed('luna', { '/name': 'Luna', '/version': '1.0.0' })

      signIn(leader.auth, accountId())

      await expect.poll(() => server.documents.get(starterCardId)?.fields.get('/description')?.value, { timeout: 8000 }).toBe('My own persona')
      expect([...leader.cards.cards.keys()].sort()).toEqual([starterCardId, 'luna'].sort())
    })

    it('keeps a starter card that remembers something, because a deletion takes its memory', async () => {
      const { leader } = await createWindows()
      const starterCardId = leader.cards.activeCardId
      await memoryRepo.write({ description: 'Favorite drink', body: 'Likes oolong tea.' }, starterCardId, 1)
      server.seed('luna', { '/name': 'Luna', '/version': '1.0.0' })

      signIn(leader.auth, accountId())

      await expect.poll(() => server.documents.get(starterCardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Iru')
      expect([...leader.cards.cards.keys()].sort()).toEqual([starterCardId, 'luna'].sort())
    })

    it('keeps a starter card that the user talked to before the sign-in', async () => {
      const { leader } = await createWindows()
      const starterCardId = leader.cards.activeCardId
      // A profile has one chat space. The chats from before the sign-in are in it.
      await chatSessionsRepo.saveIndex({ userId: PROFILE_CHAT_SCOPE_ID, characters: { [starterCardId]: { activeSessionId: 'session-a', sessions: { 'session-a': { sessionId: 'session-a', userId: PROFILE_CHAT_SCOPE_ID, characterId: starterCardId, createdAt: 1, updatedAt: 1 } } } } })
      await chatSessionsRepo.saveSession('session-a', { meta: { sessionId: 'session-a', userId: PROFILE_CHAT_SCOPE_ID, characterId: starterCardId, createdAt: 1, updatedAt: 1 }, messages: [{ role: 'user', content: 'Hello', createdAt: 1, id: 'message-a' }] })
      server.seed('luna', { '/name': 'Luna', '/version': '1.0.0' })

      signIn(leader.auth, accountId())

      await expect.poll(() => server.documents.get(starterCardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Iru')
      expect([...leader.cards.cards.keys()].sort()).toEqual([starterCardId, 'luna'].sort())
    })

    it('uploads the starter card to an account without cards', async () => {
      const { leader } = await createWindows()
      const starterCardId = leader.cards.activeCardId

      signIn(leader.auth, accountId())

      await expect.poll(() => server.documents.get(starterCardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Iru')
      expect(leader.cards.activeCardId).toBe(starterCardId)
      // Found in the review of https://github.com/moeru-ai/airi/pull/3702
      // An account owns the card now. A later account must not replace it, because the removal would sync back.
      await expect.poll(() => getProfileSettingValue('card.starter-seed')).toBeNull()
    })
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/3287
  // ROOT CAUSE:
  //
  // Only `initialize` migrated the stored ReLU card. A sync run that started
  // before `initialize` compared it with the Iru built-in card and sent `ReLU`
  // as a name edit.
  //
  // We fixed this by migrating the card before each sync run.
  it('sends no name for a stored ReLU card when sync runs before initialize', async () => {
    const leaderRuntime = createSyncedPiniaPlugin({ namespace: `card-sync-${crypto.randomUUID()}`, leadership: 'leader-only', onError: vi.fn() })
    const leader = createContext(leaderRuntime)
    leaders.push(leader.cards)
    await expect.poll(() => leaderRuntime.isLeader()).toBe(true)
    leader.cards.cards.set('default', { name: 'ReLU', version: '1.0.0', description: 'My own story', extensions: leader.cards.builtInCard.extensions })

    signIn(leader.auth, accountId())
    await leader.cards.synchronizeCards()

    expect(leader.cards.cards.get('default')).toMatchObject({ name: 'Iru', description: 'My own story' })
    expect(server.documents.get('default')?.fields.has('/name')).not.toBe(true)
    expect(server.documents.get('default')?.fields.get('/description')?.value).toBe('My own story')
  })

  // https://github.com/moeru-ai/airi/issues/3124
  //
  // The selection is leader-owned. `activateCard` is listed in `synced.actions`, so
  // a follower sends it to the leader. The leader writes the key. A follower that
  // wrote the key itself would also send a replaceState proposal for state that it
  // only replicated.
  //
  // We record the key inside the action, so the write happens once, in the leader.
  it('writes the active card id when a follower selects a Character', async () => {
    const { leader, follower, onError } = await createWindows()
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => follower.cards.cards.has(cardId)).toBe(true)
    const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

    await follower.cards.activateCard(cardId)

    expect(leader.cards.activeCardId).toBe(cardId)
    expect(getProfileSettingValue('card.active-id')).toBe(cardId)
    expect(traffic.mock.calls.filter(([message]) => JSON.stringify(message).includes('replaceState'))).toHaveLength(0)
    expect(onError).not.toHaveBeenCalled()
  })

  // A follower that ran the action itself would write the remote card into its own
  // state and send the plugin a replaceState proposal. The leader must write it.
  it('runs the synchronization that a follower requests in the leader', async () => {
    const { leader, follower, onError } = await createWindows()
    server.seed('remote', { '/name': 'Remote', '/version': '1.0.0' })
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)
    // The sign-in starts a run in the leader. Wait until it applied the remote card.
    await expect.poll(() => leader.cards.cards.get('remote')?.name).toBe('Remote')
    server.seed('another', { '/name': 'Another', '/version': '1.0.0' })
    const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

    await follower.cards.synchronizeCards()

    expect(leader.cards.cards.get('another')?.name).toBe('Another')
    expect(traffic.mock.calls.filter(([message]) => JSON.stringify(message).includes('replaceState'))).toHaveLength(0)
    expect(onError).not.toHaveBeenCalled()
  })

  it('pushes a card once when both windows request a run at the same time', async () => {
    const { leader, follower, onError } = await createWindows()
    const starterCardId = leader.cards.activeCardId
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)
    // The first run sends the starter card to the empty account.
    await expect.poll(() => server.documents.has(starterCardId), { timeout: 8000 }).toBe(true)
    await leader.cards.synchronizeCards()
    const pushesBefore = server.requests.push
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => follower.cards.cards.has(cardId)).toBe(true)

    await Promise.all([
      leader.cards.synchronizeCards(),
      follower.cards.synchronizeCards(),
      leader.cards.synchronizeCards(),
      follower.cards.synchronizeCards(),
    ])

    // The second window must wait for the active run. A second run that
    // pushes the same card would show a second push to the card.
    await expect.poll(() => server.documents.has(cardId)).toBe(true)
    expect(server.requests.push).toBe(pushesBefore + 1)
    expect(onError).not.toHaveBeenCalled()
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/2817
  // ROOT CAUSE:
  //
  // Each run assigned new cloud state objects. The leader published the store,
  // the follower wrote a new cards Map, and its cards watcher requested another run.
  //
  // We fixed this by keeping the objects when their content is equal.
  it('stops running after the cards match the server while a follower is open', async () => {
    const { leader, follower, onError } = await createWindows()
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => follower.cards.cardSyncStates[cardId], { timeout: 8000 }).toBe('synced')
    // Let the run that the card change requested finish.
    await new Promise(resolve => setTimeout(resolve, 2000))
    const listsAfterSync = server.requests.list

    // Two debounce periods of the cards watcher.
    await new Promise(resolve => setTimeout(resolve, 3500))

    expect(server.requests.list).toBe(listsAfterSync)
    expect(onError).not.toHaveBeenCalled()
  })

  it('does not publish a follower state proposal after a remote card arrives', async () => {
    const { leader, follower, onError } = await createWindows()
    server.seed('remote', { '/name': 'Remote', '/version': '1.0.0' })
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)
    const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

    await leader.cards.synchronizeCards()

    await expect.poll(() => follower.cards.cards.get('remote')?.name).toBe('Remote')
    // replaceState is the plugin's follower-to-leader proposal RPC. A received
    // snapshot must not call it, even when the follower watches the cards.
    expect(traffic.mock.calls.filter(([message]) => JSON.stringify(message).includes('replaceState'))).toHaveLength(0)
    expect(onError).not.toHaveBeenCalled()
  })

  it('shows the cloud state of each card in every window', async () => {
    const { leader, follower } = await createWindows()
    const starterCardId = leader.cards.activeCardId
    expect(follower.cards.cardSyncStates).toEqual({})
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)

    const cardId = await follower.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => follower.cards.cardSyncStates[cardId]).toBe('pending')
    await expect.poll(() => follower.cards.cardSyncStates[cardId], { timeout: 8000 }).toBe('synced')
    // The first run sent the starter card to the empty account.
    await expect.poll(() => follower.cards.cardSyncStates[starterCardId], { timeout: 8000 }).toBe('synced')

    await follower.cards.updateCard(cardId, { ...follower.cards.cards.get(cardId)!, name: 'Nova' })
    await expect.poll(() => follower.cards.cardSyncStates[cardId]).toBe('pending')
    await expect.poll(() => follower.cards.cardSyncStates[cardId], { timeout: 8000 }).toBe('synced')
  })

  // The server answers 413 for a card when the account is full. The card must
  // not hold back the cards after it, and the window must tell the user.
  it('marks a card that the server refuses and still sends the other cards', async () => {
    const { leader, follower, onError } = await createWindows()
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)
    const refusedId = await leader.cards.addCard({ name: 'Too much', version: '1.0.0' }, 'scratch')
    const acceptedId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    server.refusing.add(refusedId)

    await leader.cards.synchronizeCards()

    await expect.poll(() => follower.cards.cardSyncStates[refusedId]).toBe('refused')
    expect(follower.cards.cardSyncStates[acceptedId]).toBe('synced')
    expect(server.documents.has(acceptedId)).toBe(true)
    expect(server.documents.has(refusedId)).toBe(false)
    expect(follower.cards.cards.get(refusedId)?.name).toBe('Too much')
    expect(onError).not.toHaveBeenCalled()
  })

  it('sends nothing for a user without an account', async () => {
    const { follower, onError } = await createWindows()

    await follower.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await follower.cards.synchronizeCards()

    expect(cardRequestsOf(server.fetchCards)).toEqual([])
    expect(onError).not.toHaveBeenCalled()
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/2817
  // ROOT CAUSE:
  //
  // A push waits 1500 ms for the cards watcher, but the polls waited 1000 ms.
  // The restore also merged the snapshot, so later fields stayed.
  //
  // We fixed this with a longer poll timeout and a full card replace.
  it('restores a card to the content it had at a past revision', async () => {
    const { leader, follower, onError } = await createWindows()
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Luna')
    const firstRevision = server.documents.get(cardId)!.history.find(entry => entry.key === '/name')!.revision

    await leader.cards.updateCard(cardId, { ...leader.cards.cards.get(cardId)!, name: 'Nova', scenario: 'A rainy city' })
    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Nova')

    const restored = await leader.cards.restoreCardVersion(cardId, firstRevision)

    expect(restored).toBe(true)
    expect(leader.cards.cards.get(cardId)?.name).toBe('Luna')
    expect(leader.cards.cards.get(cardId)?.scenario).toBeUndefined()
    expect(onError).not.toHaveBeenCalled()
  })

  it('returns false for a revision the server does not have', async () => {
    const { leader, onError } = await createWindows()
    signIn(leader.auth, accountId())
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Luna')

    expect(await leader.cards.restoreCardVersion(cardId, 999)).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })

  it('discards a revision fetched before the owner disabled card sync', async () => {
    const { leader, follower, onError } = await createWindows()
    signIn(leader.auth, accountId())
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Luna')
    const revision = server.documents.get(cardId)!.revision
    await leader.cards.updateCard(cardId, { ...leader.cards.cards.get(cardId)!, name: 'Nova' })
    await expect.poll(() => follower.cards.cards.get(cardId)?.name).toBe('Nova')

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const response = await server.fetchCards(input, init)
      if (String(input).includes(`/${cardId}/history/${revision}`))
        useSyncPreferencesStore(leader.pinia).setEnabled('characters', false)
      return response
    }))

    expect(await leader.cards.restoreCardVersion(cardId, revision)).toBe(false)
    expect(leader.cards.cards.get(cardId)?.name).toBe('Nova')
    expect(follower.cards.cards.get(cardId)?.name).toBe('Nova')
    expect(onError).not.toHaveBeenCalled()
  })

  describe('deletion records', () => {
    async function uploadedCard() {
      const { leader, onError } = await createWindows()
      const cardId = leader.cards.activeCardId
      signIn(leader.auth, accountId())
      await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Iru')
      await leader.cards.synchronizeCards()
      return { leader, cardId, onError }
    }

    it('deletes the server copy of a card that the user deleted', async () => {
      const { leader, cardId, onError } = await uploadedCard()

      expect(await leader.cards.removeCard(cardId)).toBe(true)
      await leader.cards.synchronizeCards()

      await expect.poll(() => server.documents.get(cardId)?.deletedAt, { timeout: 8000 }).not.toBeNull()
      expect(onError).not.toHaveBeenCalled()
    })

    // The local records of the cards can go while the sync state stays, for example after a partial clear of the
    // browser storage. A missing card must come back. Sending a deletion removes it from every device.
    it('downloads a card again when the device lost it and kept the sync state', async () => {
      const { leader, cardId, onError } = await uploadedCard()

      leader.cards.resetState()
      expect(leader.cards.cards.size).toBe(0)
      await leader.cards.synchronizeCards()

      await expect.poll(() => leader.cards.cards.get(cardId)?.name, { timeout: 8000 }).toBe('Iru')
      expect(server.requests.remove).toBe(0)
      expect(server.documents.get(cardId)?.deletedAt).toBeNull()
      expect(onError).not.toHaveBeenCalled()
    })
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/3702
  describe('a device that loses its last card to another device', () => {
    async function deleteLastCardElsewhere() {
      const { leader, onError } = await createWindows()
      const cardId = leader.cards.activeCardId
      signIn(leader.auth, accountId())
      await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Iru')
      expect(leader.cards.selectedAvatarModelId).toBeDefined()

      // Another device deletes the card. The server keeps its content in the history.
      const document = server.documents.get(cardId)!
      document.revision += 1
      for (const key of document.fields.keys())
        document.history.push({ revision: document.revision, key, value: null })
      document.fields.clear()
      document.deletedAt = new Date(0).toISOString()
      await leader.cards.synchronizeCards()
      await expect.poll(() => leader.cards.cards.size, { timeout: 8000 }).toBe(0)
      return { leader, cardId, onError }
    }

    it('clears the Stage model', async () => {
      const { leader, onError } = await deleteLastCardElsewhere()

      expect(leader.cards.activeCard).toBeUndefined()
      await expect.poll(() => leader.cards.selectedAvatarModelId).toBeUndefined()
      expect(onError).not.toHaveBeenCalled()
    })

    it('checks the live account before a purge and protects a card restored on another device', async () => {
      const { leader, cardId } = await deleteLastCardElsewhere()
      expect(await leader.cards.canPurgeCard(cardId)).toBe(true)
      expect(cardRequestsOf(server.fetchCards)).toContainEqual([expect.any(URL), expect.objectContaining({ cache: 'no-store', method: 'GET' })])

      server.seed(cardId, { '/name': 'Iru' })
      expect(leader.cards.cards.has(cardId)).toBe(false)
      expect(await leader.cards.canPurgeCard(cardId)).toBe(false)
    })

    it('retains data when the account is offline, disabled or signed out', async () => {
      const { leader, cardId } = await deleteLastCardElsewhere()
      const offline = vi.fn(async () => new Response(null, { status: 503 }))
      vi.stubGlobal('fetch', offline)
      expect(await leader.cards.canPurgeCard(cardId)).toBe(false)
      expect(offline).toHaveBeenCalled()

      vi.stubGlobal('fetch', server.fetchCards)
      useSyncPreferencesStore(leader.pinia).setEnabled('characters', false)
      expect(await leader.cards.canPurgeCard(cardId)).toBe(false)
      leader.auth.$patch({ user: null, session: null })
      useSyncPreferencesStore(leader.pinia).setEnabled('characters', true)
      expect(await leader.cards.canPurgeCard(cardId)).toBe(false)
    })

    it('keeps the card in the recycle bin of this device', async () => {
      const { cardId, onError } = await deleteLastCardElsewhere()

      await expect.poll(async () => (await trashRepo.get('character', cardId))?.name, { timeout: 8000 }).toBe('Iru')
      expect(onError).not.toHaveBeenCalled()
    })

    // Found in the review of https://github.com/moeru-ai/airi/pull/3723
    it('holds the card when the recycle bin write fails, and stores it on the next run', async () => {
      const put = vi.spyOn(trashRepo, 'put').mockRejectedValueOnce(new Error('QuotaExceededError'))
      const { leader, cardId } = await deleteLastCardElsewhere()

      await vi.waitFor(() => expect(put).toHaveBeenCalled())
      expect(await trashRepo.get('character', cardId)).toBeUndefined()
      expect(getProfileSettingValue<Array<{ id: string }>>('card.trash-held')).toEqual(expect.arrayContaining([expect.objectContaining({ id: cardId })]))
      // The Stage left the removed card although the recycle bin write failed.
      // Found in the review of https://github.com/moeru-ai/airi/pull/3723
      await expect.poll(() => leader.cards.selectedAvatarModelId).toBeUndefined()

      await leader.cards.synchronizeCards()

      await expect.poll(async () => (await trashRepo.get('character', cardId))?.name, { timeout: 8000 }).toBe('Iru')
      expect(getProfileSettingValue('card.trash-held')).toBeUndefined()
      put.mockRestore()
    })

    it('activates the card with its model when the user restores it, and uploads it again', async () => {
      const { leader, cardId, onError } = await deleteLastCardElsewhere()
      await expect.poll(async () => await trashRepo.get('character', cardId), { timeout: 8000 }).toBeDefined()

      expect(await leader.cards.restoreCardFromTrash(cardId)).toBe(true)

      expect(leader.cards.activeCardId).toBe(cardId)
      expect(leader.cards.selectedAvatarModelId).toBeDefined()
      // The next run sends the whole card, and the server restores its deleted record.
      await expect.poll(() => server.documents.get(cardId)?.deletedAt, { timeout: 8000 }).toBeNull()
      expect(server.documents.get(cardId)?.fields.get('/name')?.value).toBe('Iru')
      expect(await trashRepo.get('character', cardId)).toBeUndefined()
      expect(onError).not.toHaveBeenCalled()
    })
  })

  it('sends nothing while cloud sync is off, the default, even for a signed-in user', async () => {
    const { leader, onError } = await createWindows()
    useSyncPreferencesStore(leader.pinia).setEnabled('characters', false)
    signIn(leader.auth, accountId())
    await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')

    await leader.cards.synchronizeCards()

    expect(cardRequestsOf(server.fetchCards)).toEqual([])
    expect(leader.cards.cardSyncStates).toEqual({})
    expect(onError).not.toHaveBeenCalled()
  })

  it('starts a run as soon as a signed-in user turns cloud sync on', async () => {
    const { leader, onError } = await createWindows()
    useSyncPreferencesStore(leader.pinia).setEnabled('characters', false)
    signIn(leader.auth, accountId())
    const cardId = await leader.cards.addCard({ name: 'Luna', version: '1.0.0' }, 'scratch')
    expect(cardRequestsOf(server.fetchCards)).toEqual([])

    useSyncPreferencesStore(leader.pinia).setEnabled('characters', true)

    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value).toBe('Luna')
    expect(onError).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/2855
  // ROOT CAUSE:
  //
  // A remote edit to the active card called `activateCard`, which reset
  // `selectedAvatarModelId` to the card default across leader and follower windows.
  //
  // We fixed this by keeping `selectedAvatarModelId` when reactivating the same
  // card if the updated card still lists that model.
  it('keeps the selected Avatar Model in leader and follower after a remote edit (Issue #2855)', async () => {
    const { leader, follower, onError } = await createWindows()
    signIn(leader.auth, accountId())
    await expect.poll(() => follower.auth.userId).toBe(leader.auth.userId)

    const cardId = await leader.cards.addCard({
      name: 'Luna',
      version: '1.0.0',
      description: 'Initial',
      extensions: {
        airi: {
          defaultAvatarModelId: 'default-model',
          avatarModels: [
            {
              id: 'default-model',
              displayModelId: 'preset-live2d-1',
              type: 'live2d',
              config: { controls: { disabledExpressions: [], disabledMotions: [] } },
            },
            {
              id: 'alt-model',
              displayModelId: 'preset-vrm-1',
              type: 'vrm',
              config: {},
            },
          ],
          modules: {
            consciousness: { provider: '', model: '' },
            vision: { provider: '', model: '' },
            speech: { provider: '', model: '', voice_id: '' },
          },
          agents: {},
        },
      },
    }, 'scratch')
    await leader.cards.activateCard(cardId)
    await leader.cards.selectAvatarModel('alt-model')
    await expect.poll(() => server.documents.get(cardId)?.fields.get('/name')?.value, { timeout: 8000 }).toBe('Luna')
    await expect.poll(() => follower.cards.selectedAvatarModelId).toBe('alt-model')

    // Another device edits the active card without removing the selected model.
    const document = server.documents.get(cardId)!
    document.revision += 1
    document.fields.set('/description', { revision: document.revision, value: 'Edited from another device' })
    await leader.cards.synchronizeCards()

    await expect.poll(() => leader.cards.cards.get(cardId)?.description, { timeout: 8000 }).toBe('Edited from another device')
    await expect.poll(() => follower.cards.cards.get(cardId)?.description, { timeout: 8000 }).toBe('Edited from another device')
    expect(leader.cards.selectedAvatarModelId).toBe('alt-model')
    expect(follower.cards.selectedAvatarModelId).toBe('alt-model')
    expect(onError).not.toHaveBeenCalled()
  })
})
