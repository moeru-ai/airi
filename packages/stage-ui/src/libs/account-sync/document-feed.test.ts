import type { DocumentSyncClient, RemoteDocument } from '../document-sync'
import type { DocumentMirrorRecord, DocumentMirrorStore } from './document-feed'

import { describe, expect, it, vi } from 'vitest'

import { MEMORY_PROTOCOL_VERSION } from '../memory-sync/protocol'
import { CHARACTER_CARDS_FEED, CHARACTER_MEMORIES_FEED, createDocumentSyncKind, createMirroredDocumentClient, mergeMirrorDocuments } from './document-feed'

function documentOf(id: string, revision: number, name = id): RemoteDocument {
  return { id, revision, deletedAt: null, fields: [{ key: '/name', revision, value: name }] }
}

function memoryStore(initial?: DocumentMirrorRecord): DocumentMirrorStore & { record: DocumentMirrorRecord } {
  const store = {
    record: initial ?? { ready: false, documents: {} },
    async get() {
      return store.record
    },
    async update(_feed: unknown, _accountId: string, change: (record: DocumentMirrorRecord) => DocumentMirrorRecord) {
      store.record = change(store.record)
    },
  }
  return store
}

function baseClient(overrides: Partial<DocumentSyncClient> = {}): DocumentSyncClient {
  return {
    list: vi.fn(async () => ({ documents: [] })),
    push: vi.fn(),
    remove: vi.fn(async () => true),
    history: vi.fn(async () => null),
    snapshot: vi.fn(async () => null),
    ...overrides,
  }
}

const context = { userId: 'owner', isCurrent: () => true }

describe('mergeMirrorDocuments', () => {
  it('keeps the newer copy of each document', () => {
    const merged = mergeMirrorDocuments({ a: documentOf('a', 3, 'new') }, [documentOf('a', 2, 'old'), documentOf('b', 1)])
    expect(merged.a.fields[0].value).toBe('new')
    expect(merged.b.revision).toBe(1)
  })
})

describe('createMirroredDocumentClient', () => {
  it('reads the account again when the memory switch turns on with a complete mirror', async () => {
    const store = memoryStore({ ready: true, memoryProtocol: MEMORY_PROTOCOL_VERSION, documents: { a: documentOf('a', 1) } })
    const base = baseClient({ list: vi.fn(async () => ({ documents: [documentOf('a', 2)] })) })
    const client = createMirroredDocumentClient({
      base,
      feed: CHARACTER_MEMORIES_FEED,
      accountId: 'owner',
      store,
      isCurrent: () => true,
      forceRefresh: true,
    })

    expect((await client.list()).documents[0].revision).toBe(2)
    expect(store.record.documents.a.revision).toBe(2)
  })

  it('refreshes an existing memory mirror before trusting a cursor that could skip protected documents', async () => {
    const store = memoryStore({ ready: true, documents: { a: documentOf('a', 1) } })
    const onChanged = vi.fn()
    const kind = createDocumentSyncKind({ feed: CHARACTER_MEMORIES_FEED, store, onChanged })
    const base = baseClient({ list: vi.fn(async () => ({ documents: [documentOf('a', 2)] })) })
    const client = createMirroredDocumentClient({ base, feed: CHARACTER_MEMORIES_FEED, accountId: 'owner', store, isCurrent: () => true })

    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect((await client.list()).documents[0].revision).toBe(2)
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect((await client.list()).documents[0].revision).toBe(2)
    expect(base.list).toHaveBeenCalledTimes(1)
  })

  it('reads the full list until the feed filled the mirror, and the mirror after it', async () => {
    const store = memoryStore()
    const base = baseClient({ list: vi.fn(async () => ({ documents: [documentOf('a', 1)] })) })
    const client = createMirroredDocumentClient({ base, feed: CHARACTER_CARDS_FEED, accountId: 'owner', store, isCurrent: () => true })

    expect((await client.list()).documents.map(document => document.id)).toEqual(['a'])
    expect(base.list).toHaveBeenCalledTimes(1)

    store.record = { ...store.record, ready: true, documents: { ...store.record.documents, b: documentOf('b', 1) } }
    expect((await client.list()).documents.map(document => document.id).sort()).toEqual(['a', 'b'])
    expect(base.list).toHaveBeenCalledTimes(1)
  })

  it('stores the answer of a push and a deletion in the mirror', async () => {
    const store = memoryStore({ ready: true, documents: { a: documentOf('a', 1) } })
    const base = baseClient({ push: vi.fn(async () => ({ document: documentOf('b', 1), conflicts: [] })) })
    const client = createMirroredDocumentClient({ base, feed: CHARACTER_CARDS_FEED, accountId: 'owner', store, isCurrent: () => true, now: () => 0 })

    await client.push('b', [{ key: '/name', baseRevision: 0, value: 'b' }])
    await client.remove('a', 1)

    expect(store.record.documents.b.revision).toBe(1)
    expect(store.record.documents.a).toEqual({ id: 'a', revision: 2, deletedAt: '1970-01-01T00:00:00.000Z', fields: [] })
  })
  it('writes nothing to the mirror of an account that is no longer signed in', async () => {
    const store = memoryStore()
    let current = true
    const base = baseClient({
      list: vi.fn(async () => {
        // Another account signs in while the list is on the way.
        current = false
        return { documents: [documentOf('other', 1)] }
      }),
      push: vi.fn(async () => ({ document: documentOf('b', 1), conflicts: [] })),
    })
    const client = createMirroredDocumentClient({ base, feed: CHARACTER_CARDS_FEED, accountId: 'owner', store, isCurrent: () => current })

    await client.list()
    expect(store.record.documents).toEqual({})

    // A list that starts after the change sends no request with the credentials of the new account.
    await client.list()
    expect(base.list).toHaveBeenCalledTimes(1)

    await client.push('b', [{ key: '/name', baseRevision: 0, value: 'b' }])
    expect(store.record.documents).toEqual({})
  })
})

describe('createDocumentSyncKind', () => {
  it('starts one memory run after a page with a new erasure and no document changes', async () => {
    const store = memoryStore({ ready: true, memoryProtocol: MEMORY_PROTOCOL_VERSION, documents: {} })
    const onChanged = vi.fn()
    const kind = createDocumentSyncKind({ feed: CHARACTER_MEMORIES_FEED, store, onChanged })
    const changes = { chats: [], messages: [], memoryErasuresChanged: true }

    await kind.apply(changes, context, 'page')
    expect(onChanged).not.toHaveBeenCalled()
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)

    await kind.apply({ chats: [], messages: [] }, context, 'page')
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)

    await kind.apply(changes, context, 'event')
    expect(onChanged).toHaveBeenCalledTimes(2)
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('discards a memory event when the switch turns off before the mirror lock is available', async () => {
    const store = memoryStore({ ready: true, memoryProtocol: MEMORY_PROTOCOL_VERSION, documents: {} })
    const onChanged = vi.fn()
    let current = true
    const update = store.update
    store.update = async (...args) => {
      current = false
      await update(...args)
    }
    const kind = createDocumentSyncKind({ feed: CHARACTER_MEMORIES_FEED, store, onChanged })
    await kind.apply({ chats: [], messages: [], characterMemories: [documentOf('a', 1)] }, { userId: 'owner', isCurrent: () => current }, 'event')
    expect(store.record.documents).toEqual({})
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('fills the mirror from the feed and starts a run of the feature after the feed read', async () => {
    const store = memoryStore()
    const onChanged = vi.fn()
    const kind = createDocumentSyncKind({ feed: CHARACTER_CARDS_FEED, store, onChanged })

    await kind.apply({ chats: [], messages: [], characterCards: [documentOf('a', 1)], characterMemories: [] }, context, 'page')
    expect(onChanged).not.toHaveBeenCalled()

    await kind.push(context)
    expect(store.record.ready).toBe(true)
    expect(onChanged).toHaveBeenCalledTimes(1)

    // A run without a new change starts no run of the feature.
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(1)

    // A pushed event for a complete mirror starts the run of the feature at once.
    await kind.apply({ chats: [], messages: [], characterCards: [documentOf('b', 1)] }, context, 'event')
    expect(onChanged).toHaveBeenCalledTimes(2)

    // A page of a later read waits for the end of the read, because a later page can delete the same card.
    await kind.apply({ chats: [], messages: [], characterCards: [documentOf('c', 1)] }, context, 'page')
    expect(onChanged).toHaveBeenCalledTimes(2)
    await kind.push(context)
    expect(onChanged).toHaveBeenCalledTimes(3)
  })

  it('takes a deleted document from the feed as a deleted document, not as an absent one', async () => {
    const store = memoryStore({ ready: true, documents: { a: documentOf('a', 1) } })
    const kind = createDocumentSyncKind({ feed: CHARACTER_CARDS_FEED, store, onChanged: () => {} })

    await kind.apply({ chats: [], messages: [], characterCards: [{ id: 'a', revision: 2, deletedAt: '2026-12-18T00:00:00.000Z', fields: [] }], characterMemories: [] }, context, 'page')
    expect(store.record.documents.a.deletedAt).not.toBeNull()
  })

  it('forgets the mirror on a reset', async () => {
    const store = memoryStore({ ready: true, documents: { a: documentOf('a', 1) } })
    const kind = createDocumentSyncKind({ feed: CHARACTER_CARDS_FEED, store, onChanged: () => {} })
    await kind.reset(context)
    expect(store.record).toEqual({ ready: false, documents: {} })
  })
})
