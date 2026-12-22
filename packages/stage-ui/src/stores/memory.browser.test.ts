import { bootstrapClientStorage, resetClientStorageForTesting } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia } from 'pinia'
import { prefixStorage } from 'unstorage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { storage } from '../database/storage'
import { memoryCatalogFor } from '../libs/memory-context'
import { encodeMemoryKnowledge, memoryKnowledgeOf } from '../libs/memory-knowledge'
import { useMemoryStore } from './memory'

const records = prefixStorage(storage, 'memory')
const stores: ReturnType<typeof createPinia>[] = []

/** Each store stands for one window. */
function createStore() {
  const pinia = createPinia()
  stores.push(pinia)
  return useMemoryStore(pinia)
}

describe('memory store', () => {
  beforeEach(async () => {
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
    expect(await memory.forget(own.id, 'focus')).toBe(true)
    // A run cannot forget a general memory either.
    expect(await memory.forget(tone.id, 'focus')).toBe(false)
    expect(await memory.write({ description: '', body: ' ' }, 'airi')).toBeUndefined()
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

  // https://github.com/moeru-ai/airi/issues/3786
  // ROOT CAUSE:
  // The index included every description. Budgeted selection bounds the prompt and leaves the persisted entries intact.
  it('issue #3786: bounds the index without deleting stored memories', async () => {
    const memory = createStore()
    await memory.addEntries(Array.from({ length: 200 }, (_, index) => ({
      description: `Preference ${index}: ${'茶'.repeat(100)}`,
      body: `Remembered fact ${index}.`,
      persona: 'airi',
    })))

    expect(new TextEncoder().encode(memory.indexFor('airi')).length).toBeLessThanOrEqual(4096)
    expect(memory.entries).toHaveLength(200)
    expect(await memoryRepo.list()).toHaveLength(200)
  })

  it('refuses writes without a character instead of creating general memories', async () => {
    const memory = createStore()
    await memory.ready()

    expect(await memory.write({ description: 'Affection preference', body: 'Use a gentle tone.' }, '')).toBeUndefined()
    expect(await memoryRepo.list()).toEqual([])
  })

  it('recalls saved relationship preferences after restart and applies corrections and forgetting', async () => {
    const memory = createStore()
    const preference = (await memory.write({ description: 'Affection preference', body: 'Use a gentle tone.' }, 'airi'))!
    const restarted = createStore()
    await restarted.ready()

    const recall = async () => JSON.parse(await restarted.search('gentle', 'airi', 0)) as { total: number, hits: Array<{ id: string, body: string }> }
    expect((await recall()).hits).toEqual([expect.objectContaining({ id: preference.id, body: 'Use a gentle tone.' })])
    expect(JSON.parse(await restarted.search('gentle', 'other', 0)).hits).toEqual([])
    await memory.write({ id: preference.id, description: 'Affection preference', body: 'Use a playful tone.' }, 'airi')
    await vi.waitFor(async () => expect((await recall()).total).toBe(0))
    expect(JSON.parse(await restarted.search('playful', 'airi', 0)).hits).toEqual([expect.objectContaining({ id: preference.id, body: 'Use a playful tone.' })])
    await memory.forget(preference.id, 'airi')
    await vi.waitFor(async () => expect(JSON.parse(await restarted.search('playful', 'airi', 0)).total).toBe(0))
  })

  it('persists categorized lessons across windows and keeps corrections and forgetting in the catalog', async () => {
    const memory = createStore()
    const lesson = {
      kind: 'lesson' as const,
      topic: 'Planning',
      tags: ['calendar'],
      importance: 'high' as const,
      situation: 'Planning a meeting.',
      mistake: 'Assumed a time zone.',
      correction: 'Ask which time zone applies.',
      evidence: 'The owner corrected the time.',
      appliesWhen: 'A schedule has no time zone.',
    }
    const origin = { sessionId: 'example-chat', turnId: 'example-turn' }
    const saved = (await memory.write({ description: 'Confirm the time zone', body: encodeMemoryKnowledge(lesson, origin) }, 'airi'))!
    const restarted = createStore()
    await restarted.ready()
    const filter = { kind: 'lesson' as const, topic: 'planning', tags: ['CALENDAR'], offset: 0 }

    expect(memoryKnowledgeOf(restarted.read(saved.id, 'airi')!)).toMatchObject({ ...lesson, origin })
    expect(JSON.parse(memoryCatalogFor(restarted.entries, 'airi', filter)).hits).toEqual([expect.objectContaining({ id: saved.id, kind: 'lesson', importance: 'high' })])
    expect(JSON.parse(memoryCatalogFor(restarted.entries, 'other', filter)).total).toBe(0)
    expect(JSON.parse(await restarted.search('time zone', 'airi', 0)).hits[0]).toMatchObject({ knowledge: { kind: 'lesson', correction: lesson.correction } })

    await memory.write({ id: saved.id, description: 'Confirm the named time zone', body: encodeMemoryKnowledge({ ...lesson, correction: 'Confirm the named time zone before conversion.' }, origin) }, 'airi')
    await vi.waitFor(() => expect(memoryKnowledgeOf(restarted.read(saved.id, 'airi')!)?.kind).toBe('lesson'))
    await vi.waitFor(() => expect(restarted.read(saved.id, 'airi')?.body).toContain('before conversion'))
    expect(JSON.parse(memoryCatalogFor(restarted.entries, 'airi', filter)).total).toBe(1)
    await memory.forget(saved.id, 'airi')
    await vi.waitFor(() => expect(JSON.parse(memoryCatalogFor(restarted.entries, 'airi', filter)).total).toBe(0))
    expect(await memoryRepo.list()).toEqual([])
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
      { documentId: 'airi', entries: [{ ...tea, body: 'Likes green tea.', updatedAt: 1000 }], added: [] },
      { documentId: 'luna', entries: [{ id: 'walk', description: 'Habit', body: 'Walks at night.', persona: 'luna', updatedAt: 1000 }], added: [] },
    ], read.versions, 2000)

    expect(rejected).toEqual(['airi'])
    expect((await memoryRepo.list()).map(entry => entry.body).sort()).toEqual(['Likes oolong tea.', 'Walks at night.'])
  })

  it('removes the memories that a synced document no longer holds, as tombstones', async () => {
    const memory = createStore()
    const tea = (await memory.write({ description: 'Favorite drink', body: 'Likes tea.' }, 'airi'))!
    const walk = (await memory.write({ description: 'Habit', body: 'Walks at night.' }, 'airi'))!
    const read = await memoryRepo.readForSync()

    await memoryRepo.applySynced([{ documentId: 'airi', entries: [walk], added: [] }], read.versions, 3000)

    expect((await memoryRepo.list()).map(entry => entry.id)).toEqual([walk.id])
    expect(await records.getItemRaw(tea.id)).toEqual({ id: tea.id, updatedAt: 3000, deleted: true })
  })

  it('keeps an entry moved to general when the same batch empties its old card document', async () => {
    const memory = createStore()
    const tea = (await memory.write({ description: 'Favorite drink', body: 'Likes tea.' }, 'airi'))!
    const read = await memoryRepo.readForSync()
    const { persona: _card, ...generalTea } = tea

    const { rejected } = await memoryRepo.applySynced([
      { documentId: '~general', entries: [{ ...generalTea, updatedAt: 4000 }], added: [] },
      { documentId: 'airi', entries: [], added: [] },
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

  it('rechecks stored general entries under lock and skips rewrites for entries deleted in another window', async () => {
    const windowA = createStore()
    const windowB = createStore()
    const [id] = await windowA.addEntries([{ description: 'Favorite drink', body: 'Likes tea.' }])
    await windowB.ready()

    await memoryRepo.remove([id!], Date.now())
    await windowA.changeGeneral([{ ids: [id!], description: 'Updated drink', body: 'Likes coffee.' }])

    expect(await memoryRepo.list()).toEqual([])
  })

  it('commits approved general rewrites atomically in storage', async () => {
    const memory = createStore()
    const [firstId, secondId] = await memory.addEntries([
      { description: 'Pet', body: 'Likes cats.' },
      { description: 'Cat name', body: 'Has a cat named Tuanzi.' },
    ])

    await memory.changeGeneral([{ ids: [firstId!, secondId!], description: 'Cat', body: 'Likes cats. Has a cat named Tuanzi.' }])

    const stored = await memoryRepo.list()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ description: 'Cat', body: 'Likes cats. Has a cat named Tuanzi.' })
    expect(await records.getItemRaw(firstId!)).toMatchObject({ id: firstId, deleted: true })
    expect(await records.getItemRaw(secondId!)).toMatchObject({ id: secondId, deleted: true })
  })
})
