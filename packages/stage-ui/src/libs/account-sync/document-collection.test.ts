import type { DocumentFields, RemoteDocument, SyncState } from '../document-sync'
import type { DocumentCollection } from './document-collection'
import type { DocumentMirrorRecord, DocumentMirrorStore } from './document-feed'

import { describe, expect, it, vi } from 'vitest'

import { createDocumentCollectionKind } from './document-collection'
import { RECIPES_FEED } from './document-feed'

function documentOf(id: string, revision: number, name: string): RemoteDocument {
  return { id, revision, deletedAt: null, fields: [{ key: '/name', revision, value: name }] }
}

function memoryMirror(initial?: DocumentMirrorRecord): DocumentMirrorStore & { record: DocumentMirrorRecord } {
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

function memoryStates() {
  const states = new Map<string, SyncState>()
  return {
    states,
    async getState(name: string, userId: string) {
      return states.get(`${name}/${userId}`)
    },
    async saveState(name: string, userId: string, state: SyncState) {
      states.set(`${name}/${userId}`, state)
    },
  }
}

function localCollection(options: { enabled?: boolean, local?: Record<string, DocumentFields> } = {}) {
  const local: Record<string, DocumentFields> = { ...options.local }
  const collection: DocumentCollection = {
    feed: RECIPES_FEED,
    path: '/api/v1/recipes',
    isEnabled: () => options.enabled ?? true,
    readLocal: () => structuredClone(local),
    readDeleted: () => new Set(),
    applyLocal: vi.fn(async (changes) => {
      Object.assign(local, changes.upserts)
      return { rejected: [] }
    }),
  }
  return { collection, local }
}

const context = { userId: 'owner', isCurrent: () => true }

function pushAnswer(documentId: string, name: string, revision: number) {
  return new Response(JSON.stringify({ document: documentOf(documentId, revision, name), conflicts: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

describe('createDocumentCollectionKind', () => {
  it('applies the documents of the mirror to the device and sends the local changes in the push step', async () => {
    const mirror = memoryMirror({ ready: true, documents: { a: documentOf('a', 1, 'from account') } })
    const fetch = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => pushAnswer('b', 'local', 1))
    const { collection, local } = localCollection({ local: { b: { '/name': 'local' } } })
    const kind = createDocumentCollectionKind({ collection, mirror, states: memoryStates(), serverUrl: 'https://example.com', fetch, onChanged: vi.fn() })

    const result = await kind.push(context)

    expect(result).toEqual({ pending: 0, refused: [] })
    expect(local.a).toEqual({ '/name': 'from account' })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0][0])).toBe('https://example.com/api/v1/recipes/b')
    // The answer of the push reaches the mirror, so the next run reads it without a list request.
    expect(mirror.record.documents.b.revision).toBe(1)
  })

  it('sends nothing while the switch is off, and still marks the mirror complete', async () => {
    const mirror = memoryMirror()
    const fetch = vi.fn()
    const { collection } = localCollection({ enabled: false, local: { b: { '/name': 'local' } } })
    const kind = createDocumentCollectionKind({ collection, mirror, states: memoryStates(), serverUrl: 'https://example.com', fetch, onChanged: vi.fn() })

    await kind.push(context)

    expect(fetch).not.toHaveBeenCalled()
    expect(mirror.record.ready).toBe(true)
  })

  it('asks for a run when a pushed change reaches a complete mirror', async () => {
    const onChanged = vi.fn()
    const mirror = memoryMirror({ ready: true, documents: {} })
    const { collection } = localCollection()
    const kind = createDocumentCollectionKind({ collection, mirror, states: memoryStates(), serverUrl: 'https://example.com', fetch: vi.fn(), onChanged })

    await kind.apply({ chats: [], messages: [], recipes: [documentOf('a', 2, 'new')] }, context, 'page')
    await kind.apply({ chats: [], messages: [], settings: [documentOf('preferences', 2, 'other kind')] }, context, 'page')

    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(mirror.record.documents.a.revision).toBe(2)
    expect(mirror.record.documents.preferences).toBeUndefined()
  })

  it('reports a document that the account refuses and goes on', async () => {
    const mirror = memoryMirror({ ready: true, documents: {} })
    const fetch = vi.fn(async () => new Response('{}', { status: 413, statusText: 'Payload Too Large' }))
    const { collection } = localCollection({ local: { big: { '/name': 'x' } } })
    const kind = createDocumentCollectionKind({ collection, mirror, states: memoryStates(), serverUrl: 'https://example.com', fetch, onChanged: vi.fn() })

    expect(await kind.push(context)).toEqual({ pending: 1, refused: [{ id: 'big', reason: 'invalid' }] })
  })

  it('stops without a request after an account change', async () => {
    const mirror = memoryMirror({ ready: true, documents: {} })
    const fetch = vi.fn()
    const { collection } = localCollection({ local: { b: { '/name': 'local' } } })
    const kind = createDocumentCollectionKind({ collection, mirror, states: memoryStates(), serverUrl: 'https://example.com', fetch, onChanged: vi.fn() })

    await kind.push({ userId: 'owner', isCurrent: () => false })

    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the sync state of a document that the device does not sync now', async () => {
    const mirror = memoryMirror({ ready: true, documents: { preferences: documentOf('preferences', 1, 'a') } })
    const states = memoryStates()
    const providers = { revision: 3, fields: { '/name': { revision: 3, value: 'kept' } } }
    states.states.set(`${RECIPES_FEED.name}/owner`, { documents: { providers } })
    const { collection } = localCollection({ local: { preferences: { '/name': 'a' } } })
    collection.documentIds = () => new Set(['preferences'])
    const kind = createDocumentCollectionKind({ collection, mirror, states, serverUrl: 'https://example.com', fetch: vi.fn(), onChanged: vi.fn() })

    await kind.push(context)

    expect(states.states.get(`${RECIPES_FEED.name}/owner`)?.documents.providers).toEqual(providers)
    expect(states.states.get(`${RECIPES_FEED.name}/owner`)?.documents.preferences?.revision).toBe(1)
  })

  it('neither sends, takes, nor removes a field that the device does not sync now, and keeps its sync state', async () => {
    // The account has a name and a key. The device has a newer name, and a key of its own that it keeps back.
    const remote: RemoteDocument = {
      id: 'a',
      revision: 2,
      deletedAt: null,
      fields: [{ key: '/name', revision: 1, value: 'old' }, { key: '/key', revision: 2, value: 'account-key' }],
    }
    const mirror = memoryMirror({ ready: true, documents: { a: remote } })
    const states = memoryStates()
    const keyState = { revision: 2, value: 'account-key' }
    states.states.set(`${RECIPES_FEED.name}/owner`, { documents: { a: { revision: 2, fields: { '/name': { revision: 1, value: 'old' }, '/key': keyState } } } })
    const fetch = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => new Response(JSON.stringify({
      document: { ...remote, revision: 3, fields: [{ key: '/name', revision: 3, value: 'new' }, remote.fields[1]] },
      conflicts: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const { collection, local } = localCollection({ local: { a: { '/name': 'new' } } })
    collection.isFieldSynced = (_documentId, fieldKey) => fieldKey !== '/key'
    const kind = createDocumentCollectionKind({ collection, mirror, states, serverUrl: 'https://example.com', fetch, onChanged: vi.fn() })

    await kind.push(context)

    expect(fetch).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as { fields: Array<{ key: string }> }
    expect(body.fields.map(field => field.key)).toEqual(['/name'])
    // The local document never took the key of the account.
    expect(local.a).toEqual({ '/name': 'new' })
    expect(states.states.get(`${RECIPES_FEED.name}/owner`)?.documents.a?.fields['/key']).toEqual(keyState)
  })
})
