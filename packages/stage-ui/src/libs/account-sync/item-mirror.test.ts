import type { SyncDisplayModel, SyncProvider } from '@proj-airi/server-sdk-shared/v2'

import type { ItemMirrorRecord, ItemMirrorStore } from './item-mirror'

import { describe, expect, it, vi } from 'vitest'

import { createItemMirror, createItemMirrorKind, DISPLAY_MODELS_FEED, PROVIDERS_FEED } from './item-mirror'

function modelOf(id: string, revision: number, name = id): SyncDisplayModel {
  return { id, format: 'vrm', name, originalFilename: `${id}.vrm`, byteSize: 1, sha256: 'abc', previewImage: null, revision, createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T00:00:00.000Z', deletedAt: null }
}

function memoryStore() {
  const records = new Map<string, ItemMirrorRecord<unknown>>()
  const store: ItemMirrorStore = {
    async get<Item>(name: string, accountId: string) {
      return (records.get(`${name}/${accountId}`) ?? { ready: false, items: {} }) as ItemMirrorRecord<Item>
    },
    async update<Item>(name: string, accountId: string, change: (record: ItemMirrorRecord<Item>) => ItemMirrorRecord<Item>) {
      records.set(`${name}/${accountId}`, change(await store.get<Item>(name, accountId)))
    },
  }
  return store
}

const context = { userId: 'owner', isCurrent: () => true }

describe('createItemMirrorKind', () => {
  it('fills the mirror from the feed, and starts the run of the feature after the read and for a later event', async () => {
    const store = memoryStore()
    const onChanged = vi.fn()
    const kind = createItemMirrorKind({ feed: DISPLAY_MODELS_FEED, store, isEnabled: () => true, onChanged })
    const mirror = createItemMirror({ feed: DISPLAY_MODELS_FEED, store, accountId: 'owner', isCurrent: () => true })

    await kind.apply({ chats: [], messages: [], displayModels: [modelOf('a', 1)] }, context, 'page')
    expect(onChanged).not.toHaveBeenCalled()
    expect(await mirror.read()).toBeUndefined()

    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect((await mirror.read())?.map(model => model.id)).toEqual(['a'])

    await kind.apply({ chats: [], messages: [], displayModels: [modelOf('a', 2, 'renamed')] }, context, 'event')
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('waits for the end of a multi-page read before it starts the feature, so a deletion on a later page counts', async () => {
    const store = memoryStore()
    const onChanged = vi.fn()
    const kind = createItemMirrorKind({ feed: PROVIDERS_FEED, store, isEnabled: () => true, onChanged })
    const mirror = createItemMirror({ feed: PROVIDERS_FEED, store, accountId: 'owner', isCurrent: () => true })
    await kind.push(context)
    onChanged.mockClear()

    await kind.apply({ chats: [], messages: [], providers: [providerOf('p1', '2026-12-19T01:00:00.000Z')] }, context, 'page')
    expect(onChanged).not.toHaveBeenCalled()
    await kind.apply({ chats: [], messages: [], providers: [{ ...providerOf('p1', '2026-12-19T02:00:00.000Z'), deletedAt: '2026-12-19T02:00:00.000Z' }] }, context, 'page')
    expect(onChanged).not.toHaveBeenCalled()

    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect((await mirror.get('p1'))?.deletedAt).not.toBeNull()
  })

  it('keeps the newer copy when a write answer and a feed page arrive in either order', async () => {
    const store = memoryStore()
    const mirror = createItemMirror({ feed: DISPLAY_MODELS_FEED, store, accountId: 'owner', isCurrent: () => true })
    await mirror.put([modelOf('a', 3, 'new')])
    await mirror.put([modelOf('a', 2, 'old')])
    await store.update('display-models', 'owner', record => ({ ...record, ready: true }))

    expect((await mirror.read())?.[0].name).toBe('new')
  })

  it('writes nothing after an account change', async () => {
    const store = memoryStore()
    const mirror = createItemMirror({ feed: DISPLAY_MODELS_FEED, store, accountId: 'owner', isCurrent: () => false })
    await mirror.put([modelOf('a', 1)])

    expect(await store.get('display-models', 'owner')).toEqual({ ready: false, items: {} })
  })

  it('starts the run of the feature on each push while local changes wait, and reports them', async () => {
    const onChanged = vi.fn()
    let pending = 2
    const kind = createItemMirrorKind({ feed: PROVIDERS_FEED, store: memoryStore(), isEnabled: () => true, onChanged, pending: () => pending })
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(await kind.push(context)).toEqual({ pending: 2, refused: [] })
    expect(onChanged).toHaveBeenCalledTimes(2)

    pending = 0
    expect(await kind.push(context)).toEqual({ pending: 0, refused: [] })
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('drops only the version that the device deleted, and keeps a newer write of the server', async () => {
    const store = memoryStore()
    const mirror = createItemMirror({ feed: PROVIDERS_FEED, store, accountId: 'owner', isCurrent: () => true })
    const read = providerOf('p1', '2026-12-19T01:00:00.000Z')
    await mirror.put([read])
    await mirror.forget('p1', read)
    expect(await mirror.get('p1')).toBeUndefined()

    // Another device wrote the connection after the deletion, and the feed delivered it first.
    await mirror.put([read])
    const newer = providerOf('p1', '2026-12-19T02:00:00.000Z')
    await mirror.put([newer])
    await mirror.forget('p1', read)
    expect(await mirror.get('p1')).toEqual(newer)
  })
})

function providerOf(id: string, updatedAt: string): SyncProvider {
  return { id, definitionId: 'openai', config: {}, createdAt: updatedAt, updatedAt, deletedAt: null }
}
