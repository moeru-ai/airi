import type { ChatSessionMeta } from '../types/chat-session'
import type { MemoryEntry } from '../types/memory'
import type { TrashPayloads } from '../types/trash'

import { subDays } from 'date-fns'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'

import { trashRepo } from '../database/repos/trash.repo'
import { storage } from '../database/storage'
import { useProfilesStore } from './profiles'
import { useTrashStore } from './trash'

const now = new Date(2026, 0, 10)

vi.mock('../database/storage', async (importOriginal) => {
  const { createStorage } = await import('unstorage')
  const { default: memoryDriver } = await import('unstorage/drivers/memory')
  return {
    ...await importOriginal<typeof import('../database/storage')>(),
    storage: createStorage({ driver: memoryDriver() }),
  }
})

const userId = ref('local')
const sessionVersion = ref(0)
const cards = reactive(new Map<string, { name: string }>())
const synchronizeCards = vi.fn(async () => {})
const canPurgeCard = vi.fn(async (_id: string) => true)
const restoreCardFromTrash = vi.fn(async (id: string) => {
  cards.set(id, { name: id })
  await trashRepo.remove('character', id)
  return true
})
const sessionMetas = reactive<Record<string, ChatSessionMeta>>({})
const deleteCharacterSessions = vi.fn(async (_characterId: string, _deletion: { deletedAt: number, owner: string, version: number }): Promise<number | null> => 0)
const eraseConfirmed = vi.fn(eraseMemories)

async function eraseMemories(ids: string[], _versions: Map<string, number>, _sources?: undefined, beforeCommit?: () => Promise<boolean>) {
  if (beforeCommit && !await beforeCommit())
    return false
  for (const id of ids)
    await storage.removeItem(`memory:${id}`)
  return true
}

vi.mock('./auth', () => ({ useAuthStore: () => ({ userId, sessionVersion }) }))
vi.mock('./modules/airi-card', () => ({ useAiriCardStore: () => ({ cards, synchronizeCards, canPurgeCard, restoreCardFromTrash }) }))
vi.mock('./chat/session-store', () => ({ useChatSessionStore: () => ({ sessionMetas, deleteCharacterSessions }) }))
// Purging the character includes paused memories.
vi.mock('./memory', () => ({
  useMemoryStore: () => ({
    eraseConfirmed,
  }),
}))

function meta(sessionId: string, characterId: string, owner = 'local'): ChatSessionMeta {
  return { sessionId, userId: owner, characterId, createdAt: 1, updatedAt: 1 }
}

async function saveMemory(id: string, persona?: string, fields?: Partial<MemoryEntry>) {
  await storage.setItemRaw<MemoryEntry>(`memory:${id}`, { id, description: id, body: id, persona, updatedAt: 1, ...fields })
}

async function trashCharacter(itemId: string, deletedAt: number) {
  await trashRepo.put({ kind: 'character', itemId, name: itemId, deletedAt, payload: { name: itemId } as unknown as TrashPayloads['character'] })
}

describe('trash store', () => {
  beforeEach(async () => {
    setActivePinia(createPinia())
    await storage.clear()
    userId.value = 'local'
    sessionVersion.value = 0
    cards.clear()
    for (const key of Object.keys(sessionMetas))
      delete sessionMetas[key]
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
    await trashCharacter('luna', subDays(now, 7).getTime())
    cards.set('nova', { name: 'Nova' })
    Object.assign(sessionMetas, {
      'luna-1': meta('luna-1', 'luna'),
      'luna-2': meta('luna-2', 'luna'),
      'nova-1': meta('nova-1', 'nova'),
    })
    await saveMemory('luna-fact', 'luna', { mergedIds: ['earlier'] })
    await saveMemory('paused', 'luna', { disabled: true, updatedAt: 2 })
    await saveMemory('pending', 'luna', { disabled: true, erasurePending: true })
    await saveMemory('nova-fact', 'nova')
    await saveMemory('general-fact')
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(deleteCharacterSessions).toHaveBeenCalledTimes(1)
    expect(deleteCharacterSessions).toHaveBeenCalledWith('luna', { deletedAt: subDays(now, 7).getTime(), owner: 'local', version: 0 })
    expect(eraseConfirmed).toHaveBeenCalledWith(['luna-fact', 'paused'], new Map([['luna-fact', 1], ['paused', 2]]), undefined, expect.any(Function))
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
    // Without an account nothing is synchronized first.
    expect(synchronizeCards).not.toHaveBeenCalled()
  })

  it('keeps the record for a retry if the memories changed during the purge', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    eraseConfirmed.mockResolvedValueOnce(false)
    const trash = useTrashStore()

    await expect(trash.purgeExpired(now)).rejects.toThrow('memory')
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
    await trash.purgeExpired(now)
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3895
  // ROOT CAUSE:
  // The card can return while the memory lock is busy. The store now checks the same deletion inside that lock.
  it.each(['restored', 'deleted again'])('retains memories when the card is %s while waiting for the memory lock', async (change) => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna', { disabled: true })
    eraseConfirmed.mockImplementationOnce(async (...args) => {
      if (change === 'restored')
        cards.set('luna', { name: 'Luna' })
      else
        await trashCharacter('luna', now.getTime())
      return eraseMemories(...args)
    })

    await useTrashStore().purgeExpired(now)

    expect(eraseConfirmed).toHaveBeenCalledOnce()
    expect(await storage.getItemRaw('memory:fact')).toMatchObject({ id: 'fact', disabled: true })
    if (change === 'deleted again')
      expect((await trashRepo.get('character', 'luna'))?.deletedAt).toBe(now.getTime())
  })

  // https://github.com/moeru-ai/airi/pull/3895
  // ROOT CAUSE:
  // Sync can add a memory while the purge waits for the lock. The trash record now stays until the next purge.
  it('retries a purge if sync added a paused memory while the purge waited for the lock', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('old', 'luna')
    eraseConfirmed.mockImplementationOnce(async (...args) => {
      await saveMemory('added', 'luna', { disabled: true })
      await saveMemory('other', 'nova')
      return eraseMemories(...args)
    })
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(await trashRepo.get('character', 'luna')).toBeDefined()
    expect(await storage.getItemRaw('memory:added')).toMatchObject({ disabled: true })

    await trash.purgeExpired(now)

    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
    expect(await storage.getItemRaw('memory:old')).toBeNull()
    expect(await storage.getItemRaw('memory:added')).toBeNull()
    expect(await storage.getItemRaw('memory:other')).toMatchObject({ persona: 'nova' })
  })

  it('retains memories if the chat leader cancels the purge before the follower sees a restore', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    deleteCharacterSessions.mockResolvedValueOnce(null)

    await useTrashStore().purgeExpired(now)

    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  it('retains the deletion when chat cleanup fails, then retries before erasing memories', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    deleteCharacterSessions.mockRejectedValueOnce(new Error('Chat storage unavailable'))
    const trash = useTrashStore()

    await expect(trash.purgeExpired(now)).rejects.toThrow('Chat storage unavailable')
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()

    await trash.purgeExpired(now)
    expect(deleteCharacterSessions).toHaveBeenCalledTimes(2)
    expect(eraseConfirmed).toHaveBeenCalledOnce()
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
  })

  it('leaves the new deletion intact when a character returns and is deleted again during chat cleanup', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    deleteCharacterSessions.mockImplementationOnce(async () => {
      await trashCharacter('luna', now.getTime())
      return 1
    })

    await useTrashStore().purgeExpired(now)

    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect((await trashRepo.get('character', 'luna'))?.deletedAt).toBe(now.getTime())
  })

  it('stops when the account changes during chat deletion', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    deleteCharacterSessions.mockImplementationOnce(async () => {
      userId.value = 'user-2'
      return 1
    })
    const trash = useTrashStore()

    await expect(trash.purgeExpired(now)).rejects.toThrow('account')
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  // https://github.com/moeru-ai/airi/pull/3895
  // ROOT CAUSE:
  // Switching between local profiles keeps the same account and session version.
  // The purge now checks profile changes before each deletion.
  it('keeps memories when a local profile switch starts during chat deletion', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    const profiles = useProfilesStore()
    deleteCharacterSessions.mockImplementationOnce(async () => {
      profiles.switching = true
      return 1
    })

    await useTrashStore().purgeExpired(now)

    expect(deleteCharacterSessions).toHaveBeenCalledWith('luna', { deletedAt: subDays(now, 8).getTime(), owner: 'local', version: 0 })
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  it.each(['local', 'user-1'])('keeps a bound profile intact until the server confirms deletion, signed in as %s', async (owner) => {
    userId.value = owner
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    canPurgeCard.mockResolvedValueOnce(false)
    const trash = useTrashStore()

    await trash.purgeExpired(now)
    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()

    userId.value = 'user-1'
    await trash.purgeExpired(now)
    expect(deleteCharacterSessions).toHaveBeenCalledWith('luna', { deletedAt: subDays(now, 8).getTime(), owner: 'user-1', version: 0 })
    expect(eraseConfirmed).toHaveBeenCalledWith(['fact'], new Map([['fact', 1]]), undefined, expect.any(Function))
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
  })

  it('keeps the data if the same account starts a new session during verification', async () => {
    userId.value = 'user-1'
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    canPurgeCard.mockImplementationOnce(async () => {
      sessionVersion.value++
      return true
    })
    await expect(useTrashStore().purgeExpired(now)).rejects.toThrow('account')
    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  it('respects a fresh retention period that started during synchronization', async () => {
    userId.value = 'user-1'
    await trashCharacter('luna', subDays(now, 8).getTime())
    await saveMemory('fact', 'luna')
    synchronizeCards.mockImplementationOnce(() => trashCharacter('luna', now.getTime()))

    await useTrashStore().purgeExpired(now)

    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  it('keeps a character in the recycle bin until its 7 days end', async () => {
    await trashCharacter('luna', subDays(now, 6).getTime())
    Object.assign(sessionMetas, { 'luna-1': meta('luna-1', 'luna') })
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeDefined()
  })

  it('synchronizes cards first with an account, and keeps the chats of a card that came back', async () => {
    userId.value = 'user-1'
    await trashCharacter('luna', subDays(now, 8).getTime())
    Object.assign(sessionMetas, { 'luna-1': meta('luna-1', 'luna', 'user-1') })
    await saveMemory('luna-fact', 'luna')
    // Another device restored the card. The synchronization brings it back.
    synchronizeCards.mockImplementationOnce(async () => {
      cards.set('luna', { name: 'Luna' })
    })
    const trash = useTrashStore()

    await trash.purgeExpired(now)

    expect(synchronizeCards).toHaveBeenCalledTimes(1)
    expect(deleteCharacterSessions).not.toHaveBeenCalled()
    expect(eraseConfirmed).not.toHaveBeenCalled()
    expect(await trashRepo.get('character', 'luna')).toBeUndefined()
  })

  // Found in the review of https://github.com/moeru-ai/airi/pull/3723
  it('refuses a restore that comes while the purge of the same character runs', async () => {
    await trashCharacter('luna', subDays(now, 8).getTime())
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
