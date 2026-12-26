import { bootstrapClientStorage, reconcileAccountProfile, resetClientStorageForTesting } from '@proj-airi/stage-shared/storage'
import { fromUnixTime } from 'date-fns'
import { createPinia, disposePinia } from 'pinia'
import { prefixStorage } from 'unstorage'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { documentMirrorRepo } from '../database/repos/account-sync.repo'
import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { storage } from '../database/storage'
import { applyToMirror, CHARACTER_MEMORIES_FEED } from '../libs/account-sync/document-feed'
import { authedFetch } from '../libs/auth-fetch'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useMemoryStore } from './memory'
import { useSyncPreferencesStore } from './sync-preferences'

vi.mock('../libs/auth-fetch', () => ({ authedFetch: vi.fn() }))

const records = prefixStorage(storage, 'memory')
const stores: ReturnType<typeof createPinia>[] = []

/** Each store stands for one window. */
function createStore() {
  const pinia = createPinia()
  stores.push(pinia)
  return useMemoryStore(pinia)
}

async function synchronizeAccount(accountId: string) {
  const pinia = createPinia()
  stores.push(pinia)
  useAuthStore(pinia).user = { id: accountId, name: 'Account', email: 'user@example.com', emailVerified: true, createdAt: fromUnixTime(1), updatedAt: fromUnixTime(1) }
  useSyncPreferencesStore(pinia).setEnabled('characters', true)
  await useFeatureFlagsStore(pinia).refresh()
  await useMemoryStore(pinia).synchronizeMemories()
}

describe('memory store', () => {
  beforeEach(async () => {
    vi.mocked(authedFetch).mockImplementation(async () => Response.json({ flags: [] }))
    await records.clear()
    await documentSyncRepo.removeStates('character-memories')
    await documentSyncRepo.removeStates('character-cards')
    localStorage.removeItem('memory/entries')
    // The entries are in the order of their changes, so each change gets its own time.
    let now = 1
    vi.spyOn(Date, 'now').mockImplementation(() => now++)
  })

  afterEach(async () => {
    for (const pinia of stores.splice(0))
      disposePinia(pinia)
    vi.restoreAllMocks()
    localStorage.removeItem('memory/entries')
    await records.clear()
  })

  it('validates the whole batch under the writer lock before saving either edit', async () => {
    const memory = createStore()
    const [first, second] = await memory.addEntries(['Friday', 'Saturday'].map(body => ({ description: 'Meeting', body, persona: 'planner' })))
    const plans = [first, second].map(id => ({
      input: { id, body: 'Monday', description: 'Meeting' },
      expectedVersion: memory.read(id, 'planner')!.updatedAt,
    }))
    await memory.write({ id: second, body: 'Tuesday', description: 'Meeting' }, 'planner')
    expect(await memory.writeBatch(plans, 'planner')).toBeUndefined()
    expect(memory.read(first, 'planner')?.body).toBe('Friday')
    plans[1].expectedVersion = memory.read(second, 'planner')!.updatedAt
    expect(await memory.writeBatch(plans, 'planner')).toHaveLength(2)
    expect(memory.entries.map(entry => entry.body)).toEqual(['Monday', 'Monday'])
  })

  it('rejects unversioned, duplicate and empty update targets before creating another entry', async () => {
    const memory = createStore()
    const entry = (await memory.write({ description: 'Meeting', body: 'Saturday' }, 'planner'))!
    const create = { input: { description: 'Drink', body: 'Tea' } }
    const input = { id: entry.id, description: 'Meeting', body: 'Monday' }
    const edit = { input, expectedVersion: entry.updatedAt }
    expect(await memory.writeBatch([create, { input }], 'planner')).toBeUndefined()
    expect(await memory.writeBatch([create, edit, edit], 'planner')).toBeUndefined()
    expect(await memory.writeBatch([create, { input: { ...input, id: '' } }], 'planner')).toBeUndefined()
    expect(await memoryRepo.list()).toEqual([entry])
  })

  it('retains a pause and both versions across a missing and an older backup', async () => {
    const memory = createStore()
    const old = (await memory.write({ description: 'Due', body: 'Monday' }, 'planner'))!
    const source = { sessionId: 's', messageId: 'm', quote: 'Friday' }
    await memory.write({ ...old, body: 'Friday' }, 'planner', source)
    await memory.setDisabled(old.id, true)
    await memory.restoreState({ enabled: true, entries: [] })
    await memory.restoreState({ enabled: true, entries: [old] })
    expect(memory.entries).toEqual([])
    expect(memory.disabledEntries[0]).toMatchObject({ body: 'Friday', source, history: [{ body: 'Monday' }] })
  })

  it('retains the local source and conflicting revision of a remotely merged member', async () => {
    const source = { sessionId: 'meeting', messageId: 'message', quote: 'Saturday' }
    const member = { id: 'second', body: 'Saturday', description: 'Day', updatedAt: 2, source }
    const first = { id: 'first', body: 'Noon', description: 'Time', updatedAt: 1 }
    await memoryRepo.add([first, member])
    const { versions } = await memoryRepo.readForSync()
    const merged = { ...first, updatedAt: 4, mergedIds: [member.id], body: 'Friday at noon' }
    const { snapshot } = await memoryRepo.applySynced([{
      documentId: '~general',
      entries: [merged],
      conflicts: [
        { id: member.id, body: 'Sunday', description: 'Day', updatedAt: 3, disabled: true },
        { id: member.id, body: 'Monday', description: 'Day', updatedAt: 4 },
      ],
    }], versions, 5)
    expect(snapshot.entries).toHaveLength(1)
    expect(snapshot.entries[0]).toMatchObject({
      id: first.id,
      disabled: true,
      history: [{ body: first.body }, { body: member.body, source }, { body: 'Sunday' }, { body: 'Monday' }],
    })
  })

  it('rejects two surviving entries that claim the same source', async () => {
    const original = { id: 'first', body: 'Noon', description: 'Time', updatedAt: 1, mergedIds: ['member'] }
    await memoryRepo.add([original])
    const { versions } = await memoryRepo.readForSync()
    const result = await memoryRepo.applySynced([{
      documentId: '~general',
      entries: [original, { ...original, id: 'second' }],
    }], versions, 2)
    expect(result.rejected).toEqual(['~general'])
    expect(result.snapshot.entries).toEqual([original])
  })

  it('keeps all merge identities through a rewrite and blocks restoration under any old ID', async () => {
    const memory = createStore()
    const ids = await memory.addEntries(['first', 'second', 'third'].map(body => ({ description: 'Schedule', body })))
    const backup = await memoryRepo.list()
    await memory.changeGeneral([{ ids: ids.slice(1), description: 'Schedule', body: 'Friday' }])
    await memory.changeGeneral([{ ids: ids.slice(0, 2), description: 'Schedule', body: 'Saturday' }])
    await memory.changeGeneral([{ ids: [ids[0]], description: 'Schedule', body: 'Sunday' }])
    const combined = memory.entries[0]
    expect(new Set(combined.mergedIds)).toEqual(new Set(ids.slice(1)))
    expect(await memory.eraseConfirmed([combined.id], new Map([[combined.id, combined.updatedAt]]))).toBe(true)
    await memory.restoreState({ enabled: true, entries: backup })
    expect(memory.allEntries).toEqual([])
    expect((await memoryRepo.readForSync()).erased).toEqual(new Set(ids))
  })

  it('preserves the approved general fact and its history when the owner pauses it', async () => {
    const memory = createStore()
    const [id] = await memory.addEntries([{ description: 'Schedule', body: 'Saturday' }])
    await memory.changeGeneral([{ ids: [id], description: 'Schedule', body: 'Monday' }])
    expect(memory.read(id, 'planner')).toMatchObject({ body: 'Monday', history: [{ body: 'Saturday' }] })
    await memory.changeGeneral([{ ids: [id], description: null, body: null }])
    expect(memory.read(id, 'planner')).toBeUndefined()
    expect(memory.disabledEntries[0]).toMatchObject({ id, body: 'Monday', history: [{ body: 'Saturday' }] })
  })

  it('scrubs both local copies of merged memories after sign-out without touching another account', async () => {
    const accountId = 'account-a'
    await reconcileAccountProfile({ accountId })
    const memory = createStore()
    const ids = await memory.addEntries(['Friday', 'Noon'].map(body => ({ description: 'Meeting', body })))
    // Another window merged the entries before this window received its broadcast.
    const { versions } = await memoryRepo.readForSync()
    await memoryRepo.changeGeneral([{ ids, description: 'Meeting', body: 'Friday at noon' }], versions)
    const [merged] = await memoryRepo.list()
    const retained = { key: '/other', revision: 2, value: { description: 'Drink', body: 'Tea' } }
    const fields = [retained, { key: `/${ids[1]}`, revision: 1, value: { description: 'Meeting', body: 'Noon' } }]
    const state = { documents: { card: { revision: 2, fields: Object.fromEntries(fields.map(({ key, ...field }) => [key, field])) } } }
    const mirror = { ready: true, documents: { card: { id: 'card', revision: 2, deletedAt: null, fields } } }
    onTestFinished(async () => {
      for (const owner of [accountId, 'account-b'])
        await documentMirrorRepo.update(CHARACTER_MEMORIES_FEED, owner, () => ({ ready: false, documents: {} }))
    })
    for (const owner of [accountId, 'account-b']) {
      await documentSyncRepo.saveState(CHARACTER_MEMORIES_FEED.name, owner, state)
      await documentMirrorRepo.update(CHARACTER_MEMORIES_FEED, owner, () => mirror)
    }

    expect(await memory.eraseConfirmed([merged.id], new Map([[merged.id, merged.updatedAt]]))).toBe(true)

    const current = await documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, accountId)
    expect(current?.documents.card.fields).toEqual({ '/other': { revision: retained.revision, value: retained.value } })
    const cached = await documentMirrorRepo.get(CHARACTER_MEMORIES_FEED, accountId)
    expect(cached.documents.card.fields).toEqual([retained])
    expect(await documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, 'account-b')).toEqual(state)
    expect(await documentMirrorRepo.get(CHARACTER_MEMORIES_FEED, 'account-b')).toEqual(mirror)
    expect(memory.pendingErasureCount).toBe(0)
  })

  it('checks cancellation under the writer lock before touching sources or memories', async () => {
    const memory = createStore()
    const entry = (await memory.write({ description: 'Meeting', body: 'Saturday' }, 'planner'))!
    const applySources = vi.fn(async () => true)
    const beforeCommit = vi.fn(async () => {
      const locks = await navigator.locks.query()
      expect(locks.held?.map(lock => lock.name)).toContain('airi:memory')
      return false
    })
    expect(await memory.eraseConfirmed([entry.id], new Map([[entry.id, entry.updatedAt]]), applySources, beforeCommit)).toBe(false)
    expect(beforeCommit).toHaveBeenCalledOnce()
    expect(applySources).not.toHaveBeenCalled()
    expect(await memoryRepo.list()).toEqual([entry])
  })

  it.each(['state', 'mirror'])('retries failed %s cleanup after a signed-out restart and stops writing once clean', async (failedCopy) => {
    const accountId = 'account-a'
    await reconcileAccountProfile({ accountId })
    const memory = createStore()
    const entry = (await memory.write({ description: 'Meeting', body: 'Saturday' }, 'planner'))!
    const field = { revision: 1, value: { description: entry.description, body: entry.body } }
    const key = `/${entry.id}`
    await documentSyncRepo.saveState(CHARACTER_MEMORIES_FEED.name, accountId, {
      documents: { planner: { revision: 1, fields: { [key]: field } } },
    })
    await documentMirrorRepo.update(CHARACTER_MEMORIES_FEED, accountId, () => ({
      ready: true,
      documents: { planner: { id: 'planner', revision: 1, deletedAt: null, fields: [{ ...field, key }] } },
    }))
    onTestFinished(() => documentMirrorRepo.update(CHARACTER_MEMORIES_FEED, accountId, () => ({ ready: false, documents: {} })))
    const save = vi.spyOn(documentSyncRepo, 'saveState')
    const update = vi.spyOn(documentMirrorRepo, 'update')
    if (failedCopy === 'state')
      save.mockRejectedValueOnce(new Error('Storage unavailable'))
    else
      update.mockRejectedValueOnce(new Error('Storage unavailable'))

    await expect(memory.eraseConfirmed([entry.id], new Map([[entry.id, entry.updatedAt]]))).rejects.toThrow(AggregateError)

    const state = await documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, accountId)
    expect(state?.documents.planner.fields).toEqual(failedCopy === 'state' ? { [key]: field } : {})
    const mirror = await documentMirrorRepo.get(CHARACTER_MEMORIES_FEED, accountId)
    expect(mirror.documents.planner.fields).toEqual(failedCopy === 'mirror' ? [{ ...field, key }] : [])
    expect((await memoryRepo.readForSync()).erased.has(entry.id)).toBe(true)
    expect(memory.read(entry.id, 'planner')).toBeUndefined()

    const restarted = createStore()
    await restarted.ready()
    const recovered = await documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, accountId)
    expect(recovered?.documents.planner.fields).toEqual({})
    expect((await documentMirrorRepo.get(CHARACTER_MEMORIES_FEED, accountId)).documents.planner.fields).toEqual([])
    save.mockClear()
    update.mockClear()
    await createStore().ready()
    expect(save).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('keeps offline erasures out of full snapshots and late feed events when the erasure request fails', async () => {
    const accountId = 'account-a'
    await reconcileAccountProfile({ accountId })
    const memory = createStore()
    const entry = (await memory.write({ description: 'Meeting', body: 'Saturday' }, 'planner'))!
    const retained = { key: '/drink', revision: 1, value: { description: 'Drink', body: 'Tea', updatedAt: 1 } }
    const erased = { key: `/${entry.id}`, revision: 1, value: { description: entry.description, body: entry.body, updatedAt: entry.updatedAt } }
    const merged = { key: '/merged', revision: 1, value: { ...erased.value, mergedIds: [entry.id] } }
    const planner = { id: 'planner', revision: 1, deletedAt: null, fields: [erased, merged, retained] }
    const feed = CHARACTER_MEMORIES_FEED
    onTestFinished(() => documentMirrorRepo.update(feed, accountId, () => ({ ready: false, documents: {} })))
    await documentMirrorRepo.update(feed, accountId, () => ({ ready: true, documents: { planner } }))
    expect(await memory.eraseConfirmed([entry.id], new Map([[entry.id, entry.updatedAt]]))).toBe(true)
    expect((await documentMirrorRepo.get(feed, accountId)).documents.planner.fields).toEqual([retained])

    const requests: string[] = []
    vi.mocked(authedFetch).mockImplementation(async (input) => {
      const { pathname } = new URL(String(input))
      if (pathname.endsWith('/feature-flags'))
        return Response.json({ flags: ['memory-sync', 'account-sync'].map(key => ({ key, mode: 'cloud-controlled', source: 'account' })) })
      if (pathname.endsWith('/erasures')) {
        requests.push('erasures')
        throw new Error('Offline')
      }
      requests.push('snapshot')
      return Response.json({ documents: [{ ...planner, revision: 2 }] })
    })
    await synchronizeAccount(accountId)
    expect(requests.slice(0, 2)).toEqual(['snapshot', 'erasures'])
    expect.soft((await documentMirrorRepo.get(feed, accountId)).documents.planner).toEqual({ ...planner, revision: 2, fields: [retained] })

    const late = { chats: [], messages: [], characterMemories: [{ ...planner, revision: 3 }] }
    await applyToMirror(feed, documentMirrorRepo, late, { userId: accountId, isCurrent: () => true })
    expect((await documentMirrorRepo.get(feed, accountId)).documents.planner).toEqual({ ...planner, revision: 3, fields: [retained] })
  })

  it('waits for a feed write that read its markers just before the local erasure', async () => {
    const accountId = 'account-a'
    await reconcileAccountProfile({ accountId })
    const memory = createStore()
    const entry = (await memory.write({ description: 'Meeting', body: 'Saturday' }, 'planner'))!
    const field = { key: `/${entry.id}`, revision: 1, value: { description: entry.description, body: entry.body } }
    const planner = { id: 'planner', revision: 1, deletedAt: null, fields: [field] }
    const feed = CHARACTER_MEMORIES_FEED
    onTestFinished(() => documentMirrorRepo.update(feed, accountId, () => ({ ready: false, documents: {} })))
    const release = Promise.withResolvers<Set<string>>()
    const markers = vi.spyOn(memoryRepo, 'listErasedIds').mockReturnValueOnce(release.promise)
    const read = vi.spyOn(documentMirrorRepo, 'get')
    const write = documentMirrorRepo.update(feed, accountId, () => ({ ready: true, documents: { planner } }))
    let erasure: Promise<boolean>
    try {
      await vi.waitFor(() => expect(markers).toHaveBeenCalled())
      erasure = memory.eraseConfirmed([entry.id], new Map([[entry.id, entry.updatedAt]]))
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(feed, accountId))
    }
    finally {
      release.resolve(new Set())
    }
    await write
    expect(await erasure).toBe(true)
    expect((await documentMirrorRepo.get(feed, accountId)).documents.planner.fields).toEqual([])
  })

  it('scrubs a remote erasure before an offline device fails to upload its own erasure', async () => {
    const accountId = 'account-a'
    await reconcileAccountProfile({ accountId })
    await memoryRepo.erase(['local-b'], new Map())
    await documentSyncRepo.saveState(CHARACTER_MEMORIES_FEED.name, accountId, {
      documents: { planner: { revision: 1, fields: { '/remote-a': { revision: 1, value: { body: 'Saturday', description: 'Meeting' } } } } },
    })
    const attempts: string[] = []
    vi.mocked(authedFetch).mockImplementation(async (input, init) => {
      const { pathname } = new URL(String(input))
      if (pathname.endsWith('/feature-flags'))
        return Response.json({ flags: [{ key: 'memory-sync', mode: 'cloud-controlled', source: 'account' }] })
      if (pathname.endsWith('/erasures')) {
        if (init?.method === 'POST') {
          attempts.push(String(init.body))
          throw new Error('Offline')
        }
        return Response.json({ records: ['remote-a'] })
      }
      return Response.json({ documents: [] })
    })
    await synchronizeAccount(accountId)

    expect(attempts).toContain(JSON.stringify({ ids: ['local-b'] }))
    const state = await documentSyncRepo.getState(CHARACTER_MEMORIES_FEED.name, accountId)
    expect(state?.documents.planner.fields).toEqual({})
    expect((await memoryRepo.readForSync()).erased).toEqual(new Set(['remote-a', 'local-b']))
  })

  it('keeps a remote erasure pending local selection across reset, migration and backup import', async () => {
    const memory = createStore()
    const entry = (await memory.write({ description: 'Budget', body: '5000' }, 'planner'))!
    const pending = {
      ...entry,
      body: '',
      description: '',
      disabled: true,
      erasurePending: true as const,
      source: { sessionId: 'meeting', messageId: 'message' },
    }
    expect(await memoryRepo.erase([entry.id], new Map([[entry.id, entry.updatedAt]]), undefined, new Map([[entry.id, pending]]))).toBe(true)
    await memory.resetState()
    await memoryRepo.add([entry])
    await memory.restoreState({ enabled: true, entries: [entry] })
    expect(memory.entries).toEqual([])
    expect(memory.disabledEntries).toEqual([pending])
    expect(await memory.setDisabled(entry.id, false)).toBe(false)
    const snapshot = await memoryRepo.readForSync()
    expect(snapshot.entries).toEqual([])
    expect(snapshot.erased.has(entry.id)).toBe(true)
  })

  it('does not share a newer private version under an earlier approval', async () => {
    const memory = createStore()
    const shown = (await memory.write({ description: 'Schedule', body: 'Friday' }, 'planner'))!
    await memory.write({ id: shown.id, description: 'Schedule', body: 'Monday' }, 'planner')
    await expect(memory.makeGeneral(shown)).rejects.toThrow('fresh approval')
    expect(memory.read(shown.id, 'reader')).toBeUndefined()
  })

  it('keeps revisions private, pauses a fact across windows and refuses a stale editor', async () => {
    const memory = createStore()
    const first = (await memory.write({ description: 'Due day', body: 'Friday' }, 'planner', { sessionId: 'first', messageId: 'message', quote: 'Friday' }))!
    const second = (await memory.write({ id: first.id, description: 'Due day', body: 'Monday' }, 'planner', undefined, first.updatedAt))!
    const third = (await memory.write({ id: first.id, description: 'Due day', body: 'Tuesday' }, 'planner', undefined, second.updatedAt))!
    expect(third.history?.map(item => item.body)).toEqual(['Friday', 'Monday'])
    expect(third.history?.[0].source?.quote).toBe('Friday')
    expect(await memory.write({ id: first.id, description: 'Wrong', body: 'Sunday' }, 'planner', undefined, second.updatedAt)).toBeUndefined()
    expect(await memory.forget(first.id, 'planner', second.updatedAt)).toBe(false)
    expect(await memory.forget(first.id, 'planner', third.updatedAt)).toBe(true)
    expect(memory.indexFor('planner')).toBe('')
    expect(memory.read(first.id, 'planner')).toBeUndefined()
    const other = createStore()
    await other.ready()
    expect(other.entries).toEqual([])
    expect(other.allEntries[0].disabled).toBe(true)
    expect(await other.write({ id: first.id, description: 'Wrong', body: 'Saturday' }, 'planner')).toBeUndefined()
    expect(await other.setDisabled(first.id, false)).toBe(true)
    await vi.waitFor(() => expect(memory.read(first.id, 'planner')?.body).toBe('Tuesday'))
    expect(memory.read(first.id, 'another')).toBeUndefined()
  })

  it('gives each new fact its own id, changes an entry by its id, and lists it in the index', async () => {
    const memory = createStore()
    const game = (await memory.write({ description: 'What the owner plays.', body: 'Porridge games.' }, 'airi'))!
    // Two facts with the same index line stay two entries.
    const other = (await memory.write({ description: 'What the owner plays.', body: 'Puzzle games on the train.' }, 'airi'))!
    await memory.write({ id: game.id, description: 'What the owner plays now.', body: 'Minecraft.' }, 'airi')

    expect(other.id).not.toBe(game.id)
    expect(memory.entries).toHaveLength(2)
    expect(memory.read(game.id, 'airi')?.body).toBe('Minecraft.')
    expect(memory.indexFor('airi')).toBe(`Your own:\n- ${other.id}: What the owner plays.\n- ${game.id}: What the owner plays now.`)
  })

  it('adds the facts of an import as general or card memories, and removes them by id', async () => {
    const memory = createStore()
    // The caller gets the ids before the first write, so it can remove the entries of a write that failed.
    const planned: string[] = []
    const ids = await memory.addEntries([
      { description: ' The owner writes Rust. ', body: ' The owner writes Rust. ', date: '2026-03-01' },
      { description: 'Notes of the novel project.', body: 'The novel has two parts.', persona: 'novel' },
      { description: 'An empty fact.', body: '  ' },
    ], ids => planned.push(...ids))

    expect(ids).toHaveLength(2)
    expect(planned).toEqual(ids)
    expect(memory.entries.map(entry => entry.date)).toEqual(['2026-03-01', undefined])
    expect(memory.indexFor('airi')).toBe(`General:\n- ${ids[0]}: The owner writes Rust.`)
    expect(memory.read(ids[1], 'novel')?.body).toBe('The novel has two parts.')
    expect(memory.read(ids[1], 'airi')).toBeUndefined()

    await memory.removeEntries(ids)

    expect(memory.entries).toEqual([])
  })

  // A card keeps its own memories. Only the owner makes one general, and then every card reads it.
  it('keeps memories on their card until the owner makes one general', async () => {
    const memory = createStore()
    const nickname = (await memory.write({ description: 'What the owner likes to be called.', body: 'Yumeka.' }, 'airi'))!
    const rules = (await memory.write({ description: 'Rules of the Discord channel.', body: 'No spoilers.' }, 'discord-host'))!

    expect(memory.indexFor('discord-host')).toBe(`Your own:\n- ${rules.id}: Rules of the Discord channel.`)
    expect(memory.read(nickname.id, 'discord-host')).toBeUndefined()

    await memory.makeGeneral(nickname)

    expect(memory.indexFor('discord-host')).toBe(`Your own:\n- ${rules.id}: Rules of the Discord channel.\nGeneral:\n- ${nickname.id}: What the owner likes to be called.`)
    expect(memory.read(nickname.id, 'discord-host')?.body).toBe('Yumeka.')
    expect(memory.entries.find(entry => entry.id === nickname.id)?.persona).toBeUndefined()
  })

  it('changes and forgets only the card own entries, and refuses an empty body', async () => {
    const memory = createStore()
    const tone = (await memory.write({ description: '', body: 'Calm.' }, 'airi'))!
    await memory.makeGeneral(tone)
    // A general memory belongs to the owner, so a write with its id adds the card's own entry.
    const own = (await memory.write({ id: tone.id, description: '', body: 'Short sentences.' }, 'focus'))!

    expect(own.id).not.toBe(tone.id)
    expect(memory.read(tone.id, 'focus')?.body).toBe('Calm.')
    expect(await memory.forget(own.id, 'focus', own.updatedAt)).toBe(true)
    // A run cannot forget a general memory either.
    expect(await memory.forget(tone.id, 'focus', tone.updatedAt)).toBe(false)
    expect(await memory.write({ description: '', body: ' ' }, 'airi')).toBeUndefined()
  })

  it('hides a stale index and notifies other windows when the read after a committed pause fails', async () => {
    const settings = createStore()
    const entry = (await settings.write({ description: 'Meeting', body: 'Saturday' }, 'planner'))!
    const chat = createStore()
    await chat.ready()
    expect(chat.read(entry.id, 'planner')).toEqual(entry)
    const version = settings.privacyVersion
    vi.spyOn(memoryRepo, 'list').mockRejectedValueOnce(new Error('Storage unavailable'))
    await expect(settings.setDisabled(entry.id, true)).rejects.toThrow('Storage unavailable')
    await expect(settings.ready()).rejects.toThrow('Storage unavailable')
    expect(settings.loadFailed).toBe(true)
    expect(settings.privacyVersion).toBeGreaterThan(version)
    expect(settings.indexFor('planner')).toBe('')
    expect(settings.read(entry.id, 'planner')).toBeUndefined()
    await vi.waitFor(() => expect(chat.disabledEntries[0]?.id).toBe(entry.id))
    expect(chat.indexFor('planner')).toBe('')
    await settings.reload()
    await settings.ready()
    expect(settings.loadFailed).toBe(false)
    expect(settings.disabledEntries[0]?.id).toBe(entry.id)
  })

  // A run writes in the chat window while the owner changes the same entry in Settings.
  it('never undoes a removal or a make-general from a window that has not read it yet', async () => {
    const chat = createStore()
    const settings = createStore()
    const nickname = (await chat.write({ description: 'What the owner likes to be called.', body: 'Yumeka.' }, 'airi'))!
    const tone = (await chat.write({ description: 'How to answer.', body: 'Calm.' }, 'airi'))!
    await vi.waitFor(() => expect(settings.entries).toHaveLength(2))

    await Promise.all([
      settings.remove(nickname),
      settings.makeGeneral(tone),
      chat.write({ id: nickname.id, description: 'What the owner likes to be called.', body: 'Yume.' }, 'airi'),
      chat.write({ id: tone.id, description: 'How to answer.', body: 'Short sentences.' }, 'airi'),
    ])

    await vi.waitFor(() => expect(settings.entries).toHaveLength(3))
    expect(await records.getItemRaw(nickname.id)).toEqual({ id: nickname.id, updatedAt: expect.any(Number), deleted: true })
    expect(settings.entries.find(entry => entry.id === tone.id)?.persona).toBeUndefined()
  })

  it('keeps the entries across restarts and shows a change in every window', async () => {
    const chat = createStore()
    const settings = createStore()
    const nickname = (await chat.write({ description: 'What the owner likes to be called.', body: 'Yumeka.' }, 'airi'))!

    await vi.waitFor(() => expect(settings.read(nickname.id, 'airi')?.body).toBe('Yumeka.'))
    const restarted = createStore()
    await vi.waitFor(() => expect(restarted.read(nickname.id, 'airi')?.body).toBe('Yumeka.'))

    await settings.remove(nickname)

    await vi.waitFor(() => expect(chat.entries).toEqual([]))
    // The removal stays as a tombstone.
    expect(await records.getItemRaw(nickname.id)).toEqual({ id: nickname.id, updatedAt: expect.any(Number), deleted: true })
  })

  it('moves the entries from localStorage once, with new ids, before it is ready', async () => {
    await resetClientStorageForTesting({ bootstrap: false })
    localStorage.setItem('memory/entries', JSON.stringify([
      { name: 'nickname', description: 'What the owner likes to be called.', body: 'Yumeka.', persona: 'airi', updatedAt: 10 },
      { name: 'tone', description: 'How to answer.', body: 'Calm.', updatedAt: 20 },
    ]))
    await bootstrapClientStorage()

    const memory = createStore()
    await memory.ready()

    expect(memory.entries).toEqual([
      { id: expect.any(String), description: 'What the owner likes to be called.', body: 'Yumeka.', persona: 'airi', updatedAt: 10 },
      { id: expect.any(String), description: 'How to answer.', body: 'Calm.', persona: undefined, updatedAt: 20 },
    ])
    // The record of the earlier layout stays after the move, so a repair can read it again.
    expect(localStorage.getItem('memory/entries')).not.toBeNull()
  })

  it('skips a synced document whose memory changed during the run, and applies the others', async () => {
    const memory = createStore()
    const tea = (await memory.write({ description: 'Favorite drink', body: 'Likes tea.' }, 'airi'))!
    const read = await memoryRepo.readForSync()
    // The character changes the memory while the run waits for the server.
    await memory.write({ id: tea.id, description: 'Favorite drink', body: 'Likes oolong tea.' }, 'airi')

    const { rejected } = await memoryRepo.applySynced([
      { documentId: 'airi', entries: [{ ...tea, body: 'Likes green tea.', updatedAt: 1000 }] },
      { documentId: 'luna', entries: [{ id: 'walk', description: 'Habit', body: 'Walks at night.', persona: 'luna', updatedAt: 1000 }] },
    ], read.versions, 2000)

    expect(rejected).toEqual(['airi'])
    expect((await memoryRepo.list()).map(entry => entry.body).sort()).toEqual(['Likes oolong tea.', 'Walks at night.'])
  })

  it('removes the memories that a synced document no longer holds, as tombstones', async () => {
    const memory = createStore()
    const tea = (await memory.write({ description: 'Favorite drink', body: 'Likes tea.' }, 'airi'))!
    const walk = (await memory.write({ description: 'Habit', body: 'Walks at night.' }, 'airi'))!
    const read = await memoryRepo.readForSync()

    await memoryRepo.applySynced([{ documentId: 'airi', entries: [walk] }], read.versions, 3000)

    expect((await memoryRepo.list()).map(entry => entry.id)).toEqual([walk.id])
    expect(await records.getItemRaw(tea.id)).toEqual({ id: tea.id, updatedAt: 3000, deleted: true })
  })

  it('keeps an entry moved to general when the same batch empties its old card document', async () => {
    const memory = createStore()
    const tea = (await memory.write({ description: 'Favorite drink', body: 'Likes tea.' }, 'airi'))!
    const read = await memoryRepo.readForSync()
    const { persona: _card, ...generalTea } = tea

    const { rejected } = await memoryRepo.applySynced([
      { documentId: '~general', entries: [{ ...generalTea, updatedAt: 4000 }] },
      { documentId: 'airi', entries: [] },
    ], read.versions, 5000)

    expect(rejected).toEqual([])
    expect(await memoryRepo.list()).toEqual([{ ...generalTea, updatedAt: 4000 }])
    expect(await records.getItemRaw(tea.id)).toEqual({ ...generalTea, updatedAt: 4000 })
  })

  it('forgets the sync state of every account on a reset, so the reset keeps the copies in the account', async () => {
    const memory = createStore()
    await memory.write({ description: 'Favorite drink', body: 'Likes tea.' }, 'airi')
    await documentSyncRepo.saveState('character-memories', 'user-1', { documents: {} })
    await documentSyncRepo.saveState('character-memories', 'user-2', { documents: {} })
    await documentSyncRepo.saveState('character-cards', 'user-1', { documents: {} })

    await memory.resetState()

    expect(memory.entries).toEqual([])
    expect(await documentSyncRepo.getState('character-memories', 'user-1')).toBeNull()
    expect(await documentSyncRepo.getState('character-memories', 'user-2')).toBeNull()
    // The state of another feature stays.
    expect(await documentSyncRepo.getState('character-cards', 'user-1')).toEqual({ documents: {} })
  })
})
