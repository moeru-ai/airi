import type { ChatSessionMeta } from '../types/chat-session'
import type { MemoryEntry } from '../types/memory'
import type { TrashPayloads } from '../types/trash'

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'

import { trashRepo } from '../database/repos/trash.repo'
import { useTrashStore } from './trash'

const DAY = 24 * 60 * 60 * 1000

vi.mock('../database/storage', async (importOriginal) => {
  const { createStorage } = await import('unstorage')
  const { default: memoryDriver } = await import('unstorage/drivers/memory')
  return {
    ...await importOriginal<typeof import('../database/storage')>(),
    storage: createStorage({ driver: memoryDriver() }),
  }
})

const userId = ref('local')
const cards = reactive(new Map<string, { name: string }>())
const synchronizeCards = vi.fn(async () => {})
const restoreCardFromTrash = vi.fn(async (id: string) => {
  cards.set(id, { name: id })
  await trashRepo.remove('character', id)
  return true
})
const sessionMetas = reactive<Record<string, ChatSessionMeta>>({})
const deleteCharacterSessions = vi.fn(async (_characterId: string) => 0)
const entries = ref<MemoryEntry[]>([])
const removeEntries = vi.fn(async (_ids: string[]) => {})

vi.mock('./auth', () => ({ useAuthStore: () => ({ userId }) }))
vi.mock('./modules/airi-card', () => ({ useAiriCardStore: () => ({ cards, synchronizeCards, restoreCardFromTrash }) }))
vi.mock('./chat/session-store', () => ({ useChatSessionStore: () => ({ sessionMetas, deleteCharacterSessions }) }))
// Purging the character includes paused memories.
vi.mock('./memory', () => ({
  useMemoryStore: () => ({
    get allEntries() { return entries.value },
    ready: async () => {},
    removeEntries,
  }),
}))

function meta(sessionId: string, characterId: string, owner = 'local'): ChatSessionMeta {
  return { sessionId, userId: owner, characterId, createdAt: 1, updatedAt: 1 }
}

function memory(id: string, persona?: string): MemoryEntry {
  return { id, description: id, body: id, ...(persona ? { persona } : {}), updatedAt: 1 }
}

async function trashCharacter(itemId: string, deletedAt: number) {
  await trashRepo.put({ kind: 'character', itemId, name: itemId, deletedAt, payload: { name: itemId } as unknown as TrashPayloads['character'] })
}

describe('trash store', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await trashRepo.clear()
    userId.value = 'local'
    cards.clear()
    for (const key of Object.keys(sessionMetas))
      delete sessionMetas[key]
    entries.value = []
    vi.clearAllMocks()
  })

  it('lists the deleted characters and their ids', async () => {
    await trashCharacter('luna', 1000)
    const trash = useTrashStore()

    await trash.load()

    expect(trash.items.map(item => item.itemId)).toEqual(['luna'])
    expect([...trash.deletedCharacterIds]).toEqual(['luna'])
  })

  it('restores a character through the card store and drops it from the list', async () => {
    await trashCharacter('luna', 1000)
    const trash = useTrashStore()

    expect(await trash.restore({ kind: 'character', itemId: 'luna' })).toBe(true)

    expect(restoreCardFromTrash).toHaveBeenCalledWith('luna')
    expect(trash.items).toEqual([])
  })

  it('deletes the chats and memories of a character after 7 days, and leaves other characters alone', async () => {
    const now = new Date(10 * DAY)
    await trashCharacter('luna', now.getTime() - 7 * DAY)
    cards.set('nova', { name: 'Nova' })
    Object.assign(sessionMetas, {
      'luna-1': meta('luna-1', 'luna'),
      'luna-2': meta('luna-2', 'luna'),
      'nova-1': meta('nova-1', 'nova'),
    })
    entries.value = [memory('luna-fact', 'luna'), { ...memory('paused', 'luna'), disabled: true }, memory('nova-fact', 'nova'), memory('general-fact')]
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(deleteCharacterSessions).toHaveBeenCalledTimes(1)
    expect(deleteCharacterSessions).toHaveBeenCalledWith('luna')
    expect(removeEntries).toHaveBeenCalledWith(['luna-fact', 'paused'])
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
    // Without an account nothing is synchronized first.
    expect(synchronizeCards).not.toHaveBeenCalled()
  })

  it('keeps a character in the recycle bin until its 7 days end', async () => {
    const now = new Date(10 * DAY)
    await trashCharacter('luna', now.getTime() - 6 * DAY)
    Object.assign(sessionMetas, { 'luna-1': meta('luna-1', 'luna') })
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  it('synchronizes cards first with an account, and keeps the chats of a card that came back', async () => {
    userId.value = 'user-1'
    const now = new Date(10 * DAY)
    await trashCharacter('luna', now.getTime() - 8 * DAY)
    Object.assign(sessionMetas, { 'luna-1': meta('luna-1', 'luna', 'user-1') })
    entries.value = [memory('luna-fact', 'luna')]
    // Another device restored the card. The synchronization brings it back.
    synchronizeCards.mockImplementationOnce(async () => {
      cards.set('luna', { name: 'Luna' })
    })
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(synchronizeCards).toHaveBeenCalledTimes(1)
    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(removeEntries).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/3723
  it('refuses a restore that comes while the purge of the same character runs', async () => {
    const now = new Date(10 * DAY)
    await trashCharacter('luna', now.getTime() - 8 * DAY)
    let finishChats!: () => void
    deleteCharacterSessions.mockImplementationOnce(() => new Promise((resolve) => {
      finishChats = () => resolve(1)
    }))
    const trash = useTrashStore()

    const purge = trash.purgeExpired(now)
    await vi.waitFor(() => expect(deleteCharacterSessions).toHaveBeenCalled())
    const restore = trash.restore({ kind: 'character', itemId: 'luna' })
    finishChats()

    await purge
    expect(await restore).toBe(false)
    expect(restoreCardFromTrash).not.toHaveBeenCalled()
    expect(cards.has('luna')).toBe(false)
  })

  it('empties the recycle bin when all data is deleted', async () => {
    await trashCharacter('luna', 1000)
    const trash = useTrashStore()

    await trash.resetState()

    expect(await trashRepo.list()).toEqual([])
    expect(trash.items).toEqual([])
  })
})
