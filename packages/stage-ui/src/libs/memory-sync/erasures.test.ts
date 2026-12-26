import type { DocumentMirrorRecord } from '../account-sync/document-feed'
import type { DocumentFields, DocumentSyncClient, RemoteDocument, SyncState } from '../document-sync'
import type { SynchronizeMemoryOptions } from './erasures'

import { describe, expect, it, vi } from 'vitest'

import { createMemoryErasureClient, createMemorySyncClient, synchronizeMemoryDocuments } from './erasures'
import { deletedMemoryDocuments, GENERAL_MEMORY_DOCUMENT_ID, memoryChangesOf, splitMemories } from './index'

const budget = { body: '5,000', description: 'Budget', updatedAt: 1 }
const date = { body: 'Saturday', description: 'Deadline', updatedAt: 1 }
const edit = { ...date, body: 'Monday', updatedAt: 2 }
const card: RemoteDocument = {
  id: 'card',
  revision: 1,
  deletedAt: null,
  fields: [
    { key: '/budget', revision: 1, value: budget },
    { key: '/date', revision: 1, value: date },
  ],
}

function device(remote: RemoteDocument) {
  const push = vi.fn<DocumentSyncClient['push']>(async (id, fields) => ({
    document: {
      id,
      revision: 3,
      deletedAt: null,
      fields: fields.flatMap(field => 'removed' in field ? [] : [{ key: field.key, revision: 3, value: field.value }]),
    },
    conflicts: [],
  }))
  let mirrored: DocumentMirrorRecord = { ready: true, documents: { card } }
  const saved: SyncState[] = []
  const applyLocal = vi.fn<SynchronizeMemoryOptions['applyLocal']>(async () => ({ rejected: [] }))
  const applyErased = vi.fn<SynchronizeMemoryOptions['applyErased']>(async () => {})
  const erase = vi.fn<SynchronizeMemoryOptions['erasureClient']['erase']>(async () => {})
  const erasedIds = vi.fn(async () => ['budget'])
  const options: SynchronizeMemoryOptions = {
    erasureClient: { erase, erasedIds },
    erased: new Set(),
    mirror: {
      ownerId: 'owner',
      store: {
        get: async () => mirrored,
        update: async (_feed, _owner, change) => {
          mirrored = change(mirrored)
        },
      },
    },
    client: {
      list: async () => ({ documents: [remote] }),
      push,
      remove: vi.fn(async () => true),
      history: async () => null,
      snapshot: async () => null,
    },
    state: {
      documents: {
        card: {
          revision: 1,
          fields: { '/date': { revision: 1, value: date }, '/budget': { revision: 1, value: budget } },
        },
      },
    },
    saveState: async (state) => { saved.push(state) },
    isCurrent: () => true,
    readLocal: () => ({ card: { '/date': edit, '/budget': { ...budget, body: '6,000', updatedAt: 3 } } }),
    readDeleted: () => new Set(),
    applyLocal,
    applyErased,
  }
  return { options, push, applyLocal, applyErased, erase, erasedIds, saved, mirror: () => mirrored }
}

describe('memory erasure client', () => {
  it('advertises erasure support on a memory push without losing its content type', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ document: card, conflicts: [] }))
    const client = createMemorySyncClient({ serverUrl: 'https://example.com', path: '/memories', fetch })
    await client.push('card', [{ key: '/date', value: date, baseRevision: 0 }])
    const headers = new Headers(fetch.mock.calls[0][1]?.headers)
    expect(headers.get('X-AIRI-Memory-Protocol')).toBe('3')
    expect(headers.get('Content-Type')).toBe('application/json')
  })

  it('reads account erasures and sends only the selected ids', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ records: ['budget'] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ records: ['bad/key'] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
    const client = createMemoryErasureClient({ serverUrl: 'https://example.com/base/', path: '/memories', fetch })

    expect(await client.erasedIds()).toEqual(['budget'])
    await client.erase(['budget'])
    expect(String(fetch.mock.calls[0][0])).toBe('https://example.com/base/memories/erasures')
    expect(fetch.mock.calls[0][1]?.cache).toBe('no-store')
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ ids: ['budget'] }) })
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('X-AIRI-Memory-Protocol')).toBe('3')
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('X-AIRI-Memory-Protocol')).toBe('3')
    await expect(client.erasedIds()).rejects.toThrow()
    await expect(client.erase(['budget'])).rejects.toThrow('HTTP 403')
  })
})

describe('synchronizeMemoryDocuments', () => {
  it('never reconciles offline edits against a partial account erasure list', async () => {
    const run = device(card)
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ records: [] }, { status: 206 }))
    run.options.erasureClient = createMemoryErasureClient({ serverUrl: 'https://example.com', path: '/memories', fetch })
    await expect(synchronizeMemoryDocuments(run.options)).rejects.toThrow('HTTP 206')
    expect(run.applyLocal).not.toHaveBeenCalled()
    expect(run.push).not.toHaveBeenCalled()
  })

  it('keeps an unconfirmed erasure pending and blocks edits until the server commits it', async () => {
    const run = device(card)
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ records: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ records: ['budget'] }))
    const counts: number[] = []
    run.options.erasureClient = createMemoryErasureClient({ serverUrl: 'https://example.com', path: '/memories', fetch })
    run.options.erased = new Set(['budget'])
    run.options.reportPending = count => counts.push(count)

    await expect(synchronizeMemoryDocuments(run.options)).rejects.toThrow('HTTP 202')
    expect(counts).toEqual([1])
    expect(run.applyLocal).not.toHaveBeenCalled()
    expect(run.push).not.toHaveBeenCalled()
    expect(run.saved).toEqual([])
  })

  it('retries only the missing batch after the server commits the first thousand erasures', async () => {
    const run = device(card)
    const confirmed = Array.from({ length: 1000 }, (_, index) => `item-${index}`)
    const counts: number[] = []
    run.options.erased = new Set(['budget', ...confirmed, 'local/key', 'last'])
    run.options.reportPending = count => counts.push(count)
    run.erase.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'))

    await expect(synchronizeMemoryDocuments(run.options)).rejects.toThrow('offline')
    expect(run.erase.mock.calls).toEqual([[confirmed], [['last']]])
    expect(counts).toEqual([1001, 1])
    expect(run.push).not.toHaveBeenCalled()
    expect(run.applyLocal).not.toHaveBeenCalled()

    run.erasedIds.mockResolvedValueOnce(['budget', ...confirmed]).mockResolvedValue(['budget', ...confirmed, 'last'])
    await synchronizeMemoryDocuments(run.options)
    expect(run.erase.mock.calls).toEqual([[confirmed], [['last']], [['last']]])
    expect(counts).toEqual([1001, 1, 1, 0])
    expect(run.push).toHaveBeenCalledWith('card', [{ key: '/date', value: edit, baseRevision: 1 }])
  })

  it('stops before releasing a member with unreadable merge metadata', async () => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const run = device({ ...card, fields: [{ key: '/date', revision: 1, value: { ...date, mergedIds: ['bad/key'] } }] })
    run.erasedIds.mockResolvedValue([])
    run.options.readLocal = () => ({ [id]: { '/budget': { ...budget, mergedIds: ['date'] } } })

    await expect(synchronizeMemoryDocuments(run.options)).rejects.toMatchObject({ name: 'ValiError' })
    expect(run.push).not.toHaveBeenCalled()
    expect(run.options.client.remove).not.toHaveBeenCalled()
    expect(run.applyLocal).not.toHaveBeenCalled()
    expect(run.saved).toEqual([])
  })

  it('keeps one account root when different merges share a source that neither device still holds', async () => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const account = { ...budget, mergedIds: ['source'] }
    const offline = { ...edit, mergedIds: ['source'], disabled: true }
    const expected = { ...account, mergedIds: ['source', 'date'], disabled: true }
    const run = device({ id, revision: 2, fields: [{ key: '/budget', value: account, revision: 2 }, card.fields[1]!], deletedAt: null })
    run.erasedIds.mockResolvedValue([])
    run.options.state.documents = { [id]: run.options.state.documents.card! }
    run.options.state.documents[id]!.fields['/source'] = { revision: 1, value: date }
    let local: DocumentFields = { '/budget': budget, '/date': offline }
    run.options.readLocal = () => ({ [id]: local })
    run.applyLocal.mockImplementation(async (changes) => {
      const [change] = memoryChangesOf(changes).documents
      if (change)
        local = splitMemories(change.entries)[id]!
      return { rejected: [] }
    })
    const initial = run.options.client.list
    run.options.client.list = async () => run.push.mock.calls.length
      ? { documents: [{ id, revision: 3, fields: [{ key: '/budget', value: expected, revision: 3 }], deletedAt: null }] }
      : initial()
    const result = await synchronizeMemoryDocuments(run.options)
    const [change] = memoryChangesOf(run.applyLocal.mock.calls[0]![0]).documents
    expect(change?.entries).toEqual([{ id: 'budget', ...expected }])
    expect(change?.conflicts).toContainEqual({ id: 'date', ...offline })
    expect(change?.conflicts).toContainEqual({ id: 'date', ...date })
    expect(local).toEqual({ '/budget': expected })
    expect(run.push.mock.calls).toEqual([[id, [
      { key: '/date', removed: true, baseRevision: 1 },
      { key: '/budget', value: expected, baseRevision: 2 },
    ]]])
    expect(Object.keys(result.state.documents[id]!.fields)).toEqual(['/budget'])
  })

  it.each([false, true])('waits for the old card to release the member before a merge, with a concurrent pause %s', async (race) => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const merged = { ...budget, mergedIds: ['date'] }
    const paused = { ...edit, disabled: true }
    const run = device(card)
    run.erasedIds.mockResolvedValue([])
    run.options.state.documents = {
      [id]: { revision: 1, fields: { '/budget': { revision: 1, value: budget } } },
      card: { revision: 1, fields: { '/date': { revision: 1, value: date } } },
    }
    let general: RemoteDocument = { id, revision: 1, fields: [card.fields[0]!], deletedAt: null }
    let source: RemoteDocument = { ...card, fields: [card.fields[1]!] }
    let local: DocumentFields = { '/budget': merged }
    run.options.client.list = async () => ({ documents: [general, source] })
    run.options.readLocal = () => ({ [id]: local })
    run.options.readDeleted = state => deletedMemoryDocuments(state, { [id]: local }, new Set(['budget', 'date']))
    run.applyLocal.mockImplementation(async (changes) => {
      for (const document of memoryChangesOf(changes).documents) {
        if (document.documentId === id)
          local = splitMemories(document.entries)[id]!
        else
          expect(document.entries).toEqual([])
      }
      return { rejected: [] }
    })
    run.push.mockImplementation(async (documentId, fields) => {
      if (documentId === 'card') {
        expect(fields).toEqual([{ key: '/date', removed: true, baseRevision: source.revision }])
        if (race && source.revision === 1) {
          source = { ...card, revision: 2, fields: [{ key: '/date', value: paused, revision: 2 }] }
          return { document: source, conflicts: ['/date'] }
        }
        source = { ...source, revision: source.revision + 1, fields: [] }
        return { document: source, conflicts: [] }
      }
      expect(source.fields).toEqual([])
      expect(fields).toEqual([{ key: '/budget', baseRevision: 1, value: race ? { ...merged, disabled: true } : merged }])
      general = { ...general, revision: 2, fields: [{ key: '/budget', revision: 2, value: local['/budget'] }] }
      return { document: general, conflicts: [] }
    })
    await synchronizeMemoryDocuments(run.options)
    expect(run.push.mock.calls.map(([target]) => target)).toEqual(race ? ['card', 'card', id] : ['card', id])
    expect(run.options.client.remove).not.toHaveBeenCalled()
    if (race) {
      const second = memoryChangesOf(run.applyLocal.mock.calls[1]![0]).documents.find(doc => doc.documentId === id)
      expect(second?.conflicts).toContainEqual({ id: 'date', ...paused })
      expect(local['/budget']).toEqual({ ...merged, disabled: true })
    }
  })

  it('keeps the account root when two devices merge the same pair in opposite orders', async () => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const server = { ...budget, mergedIds: ['date'] }
    const offline = { ...date, mergedIds: ['budget'], disabled: true }
    const expected = { ...server, disabled: true }
    const run = device({ id, revision: 2, fields: [{ key: '/budget', value: server, revision: 2 }], deletedAt: null })
    run.erasedIds.mockResolvedValue([])
    run.options.state.documents = { [id]: run.options.state.documents.card! }
    let local: DocumentFields = { '/date': offline }
    run.options.readLocal = () => ({ [id]: local })
    run.applyLocal.mockImplementation(async (changes) => {
      const [change] = memoryChangesOf(changes).documents
      if (change)
        local = splitMemories(change.entries)[id]!
      return { rejected: [] }
    })
    const initial = run.options.client.list
    run.options.client.list = async () => run.push.mock.calls.length
      ? { documents: [{ id, revision: 3, fields: [{ key: '/budget', value: expected, revision: 3 }], deletedAt: null }] }
      : initial()
    await synchronizeMemoryDocuments(run.options)
    const [change] = memoryChangesOf(run.applyLocal.mock.calls[0]![0]).documents
    expect(change?.entries).toEqual([{ id: 'budget', ...expected }])
    expect(change?.conflicts).toContainEqual({ id: 'date', ...offline })
    expect(run.push.mock.calls).toEqual([[id, [{ key: '/budget', value: expected, baseRevision: 2 }]]])
  })

  it('sends all member removals before a merged field that spans two requests', async () => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const mergedIds = Array.from({ length: 256 }, (_, index) => `item-${index}`)
    const merged = { ...budget, mergedIds }
    const fields = mergedIds.map(member => ({ key: `/${member}`, value: date, revision: 1 }))
    const run = device({ id, revision: 1, fields, deletedAt: null })
    run.erasedIds.mockResolvedValue([])
    run.options.state.documents = {}
    run.options.readLocal = () => ({ [id]: { '/budget': merged } })
    run.options.client.list = async () => ({
      documents: run.push.mock.calls.length
        ? [{ id, revision: 3, fields: [{ key: '/budget', revision: 3, value: merged }], deletedAt: null }]
        : [{ id, revision: 1, fields, deletedAt: null }],
    })
    await synchronizeMemoryDocuments(run.options)
    expect(run.push).toHaveBeenCalledTimes(2)
    expect(run.push.mock.calls[0]![1]).toEqual(fields.map(({ key }) => ({ key, removed: true, baseRevision: 1 })))
    expect(run.push.mock.calls[1]![1]).toEqual([{ key: '/budget', value: merged, baseRevision: 0 }])
  })

  it('rejects a union beyond the server limit without uploading a partial merge', async () => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const ids = Array.from({ length: 1000 }, (_, index) => `item-${index}`)
    const local = { ...budget, mergedIds: ids }
    const server = { ...budget, mergedIds: ['extra'] }
    const run = device({ id, revision: 2, fields: [{ key: '/budget', value: server, revision: 2 }], deletedAt: null })
    run.erasedIds.mockResolvedValue([])
    run.options.state = { documents: {} }
    run.options.readLocal = () => ({ [id]: { '/budget': local } })
    run.applyLocal.mockImplementation(async (changes) => {
      const result = memoryChangesOf(changes)
      expect(result.invalid).toEqual([id])
      expect(result.documents).toEqual([])
      return { rejected: result.invalid }
    })
    const result = await synchronizeMemoryDocuments(run.options)
    expect(run.push).not.toHaveBeenCalled()
    expect(run.applyLocal).toHaveBeenCalledTimes(1)
    expect(result.state.documents[id]).toBeUndefined()
    expect(local.mergedIds).toHaveLength(1000)
  })

  it.each([
    { merge: 'local', change: 'pause' },
    { merge: 'remote', change: 'pause' },
    { merge: 'local', change: 'edit' },
    { merge: 'remote', change: 'edit' },
  ])('folds a concurrent $change into a $merge merge without restoring the old id', async ({ merge, change }) => {
    const id = GENERAL_MEMORY_DOCUMENT_ID
    const merged = { ...budget, body: '5,000 by Saturday', updatedAt: 3, mergedIds: ['date'] }
    const changed = change === 'pause' ? { ...date, disabled: true, updatedAt: 2 } : edit
    const expected = change === 'pause' ? { ...merged, disabled: true } : merged
    const run = device(card)
    run.erasedIds.mockResolvedValue([])
    run.options.state.documents = { [id]: run.options.state.documents.card! }
    let local: DocumentFields = merge === 'local'
      ? { '/budget': merged }
      : { '/budget': budget, '/date': changed }
    let remote: RemoteDocument = {
      id,
      revision: 2,
      deletedAt: null,
      fields: merge === 'remote'
        ? [{ key: '/budget', revision: 2, value: merged }]
        : [card.fields[0]!, { key: '/date', revision: 2, value: changed }],
    }
    run.options.client.list = async () => ({ documents: [remote] })
    run.options.readLocal = () => ({ [id]: local })
    run.applyLocal.mockImplementation(async (changes) => {
      const [document] = memoryChangesOf(changes).documents
      if (document) {
        expect(document.entries).toEqual([{ id: 'budget', ...expected }])
        expect(document.conflicts).toContainEqual({ id: 'date', ...changed })
        local = splitMemories(document.entries)[id]!
      }
      return { rejected: [] }
    })
    run.push.mockImplementation(async (_, fields) => {
      for (const field of fields) {
        remote.fields = remote.fields.filter(current => current.key !== field.key)
        if ('value' in field)
          remote.fields.push({ key: field.key, revision: 3, value: field.value })
      }
      remote = { ...remote, revision: 3 }
      return { document: remote, conflicts: [] }
    })
    const result = await synchronizeMemoryDocuments(run.options)
    expect(local).toEqual({ '/budget': expected })
    expect(remote.fields).toEqual([{ key: '/budget', revision: merge === 'remote' && change === 'edit' ? 2 : 3, value: expected }])
    expect(Object.keys(result.state.documents[id]!.fields)).toEqual(['/budget'])
    const sent = run.push.mock.calls.flatMap(([, fields]) => fields)
    expect(sent.filter(field => field.key === '/date')).toEqual(merge === 'local' ? [{ key: '/date', removed: true, baseRevision: 2 }] : [])
  })

  it('accepts a document deletion if only the erased budget changed', async () => {
    const run = device({ ...card, revision: 2, fields: [], deletedAt: '2026-01-01' })
    run.options.readLocal = () => ({ card: { '/budget': budget, '/date': date } })
    await synchronizeMemoryDocuments(run.options)
    expect(run.push).not.toHaveBeenCalled()
    expect(run.applyLocal).toHaveBeenCalledWith({ removals: ['card'], upserts: {}, conflictCopies: [] })
  })

  it('skips invalid local ids without blocking erasures or other edits', async () => {
    const run = device(card)
    run.options.erased = new Set(['a'.repeat(65), 'bad/key', 'valid'])
    await synchronizeMemoryDocuments(run.options)
    expect(run.erase.mock.calls).toEqual([[['valid']]])
    expect(run.push).toHaveBeenCalledWith('card', [{ key: '/date', value: edit, baseRevision: 1 }])
  })

  it('scrubs a merged fact when a source id was erased', async () => {
    const merged = { ...budget, mergedIds: ['budget'] }
    const run = device({ ...card, fields: [...card.fields, { key: '/summary', revision: 1, value: merged }] })
    run.options.readLocal = () => ({ card: { '/summary': merged, '/date': date } })
    run.options.state.documents.card!.fields['/summary'] = { revision: 1, value: merged }
    const result = await synchronizeMemoryDocuments(run.options)
    expect(run.push).not.toHaveBeenCalled()
    expect(result.state.documents.card!.fields).toEqual({ '/date': { value: date, revision: 1 } })
  })

  it('erases the parent of an offline merge even if the mirror predates the merge', async () => {
    const run = device(card)
    run.erasedIds.mockResolvedValue(['source'])
    run.applyErased.mockResolvedValue(new Set(['source', 'budget']))
    await synchronizeMemoryDocuments(run.options)
    expect(run.erase).toHaveBeenCalledWith(['budget'])
    expect(run.mirror().documents.card.fields).toEqual([card.fields[1]])
    expect(run.push.mock.calls).toEqual([['card', [{ key: '/date', value: edit, baseRevision: 1 }]]])
  })

  it('checks for server-side merges after the last erasure batch before it reads a stale snapshot', async () => {
    const run = device(card)
    run.options.erased = new Set(['source'])
    run.erasedIds.mockResolvedValueOnce([]).mockResolvedValue(['source', 'budget'])
    await synchronizeMemoryDocuments(run.options)
    expect(run.erase).toHaveBeenCalledWith(['source'])
    expect(run.applyErased).toHaveBeenCalledWith(['budget'])
    expect(run.mirror().documents.card.fields).toEqual([card.fields[1]])
    expect(run.push.mock.calls).toEqual([['card', [{ key: '/date', value: edit, baseRevision: 1 }]]])
  })

  it('keeps the deadline edit if another device erases the budget after the first erasure check', async () => {
    const serverBudget = { ...budget, body: '5,500', updatedAt: 2 }
    const run = device({ ...card, revision: 2, fields: [{ key: '/budget', revision: 2, value: serverBudget }, card.fields[1]!] })
    run.erasedIds.mockResolvedValueOnce([])
    const first = run.options.client.list
    run.options.client.list = async () => run.push.mock.calls.length
      ? { documents: [{ ...card, revision: 3, fields: [{ key: '/date', revision: 3, value: edit }] }] }
      : first()
    let local = run.options.readLocal()
    run.options.readLocal = () => local
    run.applyLocal.mockImplementation(async (changes) => {
      for (const document of memoryChangesOf(changes).documents) {
        expect(document.conflicts).toEqual([{ ...budget, body: '6,000', id: 'budget', persona: 'card', updatedAt: 3 }])
        expect(document).not.toHaveProperty('added')
        local = splitMemories(document.entries)
      }
      return { rejected: [] }
    })
    const result = await synchronizeMemoryDocuments(run.options)
    expect(run.applyErased).toHaveBeenCalledWith(['budget'])
    expect(run.push.mock.calls).toEqual([['card', [{ key: '/date', value: edit, baseRevision: 1 }]]])
    expect(result.state.documents.card!.fields).toEqual({ '/date': { revision: 3, value: edit } })
  })

  it('leaves an unchanged deadline removed when only the budget conflicts', async () => {
    const updated = { ...budget, body: '5,500', updatedAt: 2 }
    const run = device({ ...card, revision: 2, fields: [{ key: '/budget', revision: 2, value: updated }] })
    run.erasedIds.mockResolvedValue([])
    const local = run.options.readLocal()
    local.card!['/date'] = date
    run.options.readLocal = () => local
    run.applyLocal.mockImplementation(async (changes) => {
      const [change] = memoryChangesOf(changes).documents
      if (change)
        local.card = splitMemories(change.entries).card!
      return { rejected: [] }
    })
    await synchronizeMemoryDocuments(run.options)
    expect(local.card).toEqual({ '/budget': updated })
    expect(run.push).not.toHaveBeenCalled()
  })

  it.each([
    { side: 'local', body: budget.body },
    { side: 'remote', body: budget.body },
    { side: 'local', body: '6,000' },
    { side: 'remote', body: '6,000' },
  ])('keeps a $side pause and any conflicting edit ($body) when the other device moves the last memory', async ({ side, body }) => {
    const paused = { ...budget, body, disabled: true, updatedAt: 2 }
    const moved = { ...budget, updatedAt: 3 }
    const run = device(card)
    run.erasedIds.mockResolvedValue([])
    run.options.state = { documents: { card: { revision: 1, fields: { '/budget': { revision: 1, value: budget } } } } }
    const general = GENERAL_MEMORY_DOCUMENT_ID
    if (side === 'local') {
      run.options.readLocal = () => ({ card: { '/budget': paused } })
      run.options.client.list = async () => ({ documents: [
        { ...card, revision: 2, fields: [], deletedAt: '2026-01-01' },
        { id: general, revision: 1, deletedAt: null, fields: [{ key: '/budget', revision: 1, value: moved }] },
      ] })
    }
    else {
      run.options.readLocal = () => ({ [general]: { '/budget': moved } })
      run.options.readDeleted = () => new Set(['card'])
      run.options.client.list = async () => ({ documents: [
        { ...card, revision: 2, fields: [{ key: '/budget', revision: 2, value: paused }] },
      ] })
    }
    await synchronizeMemoryDocuments(run.options)
    const expected = { ...moved, disabled: true }
    const { documents } = memoryChangesOf(run.applyLocal.mock.calls[0]![0])
    expect(documents.flatMap(doc => doc.entries)).toEqual([{ ...expected, id: 'budget' }])
    const shared = documents.find(doc => doc.documentId === general)
    expect(shared?.conflicts).toEqual(body === budget.body ? undefined : [{ ...paused, id: 'budget' }])
    expect(run.push).toHaveBeenCalledWith(general, [{ key: '/budget', baseRevision: side === 'local' ? 1 : 0, value: expected }])
    for (const [id, fields] of run.push.mock.calls) {
      if (id === general)
        expect(fields.map(field => 'value' in field && field.value)).toEqual([expected])
      else
        expect(fields.every(field => 'removed' in field)).toBe(true)
    }
  })

  it.each([
    { scenario: 'stale account mirror', remote: card, revision: 1 },
    { scenario: 'deleted field', remote: { ...card, revision: 2, fields: card.fields.slice(1) }, revision: 1 },
    { scenario: 'deleted document', remote: { ...card, revision: 2, deletedAt: '2026-01-01', fields: [] }, revision: 0 },
  ])('keeps the separate deadline edit after a $scenario', async ({ remote, revision }) => {
    const run = device(remote)
    const result = await synchronizeMemoryDocuments(run.options)

    expect(run.applyErased).toHaveBeenCalledWith(['budget'])
    expect(run.erase).not.toHaveBeenCalled()
    expect(run.mirror().documents.card.fields).toEqual(card.fields.slice(1))
    expect(run.push).toHaveBeenCalledTimes(1)
    expect(run.push).toHaveBeenCalledWith('card', [{ key: '/date', value: edit, baseRevision: revision }])
    for (const [changes] of run.applyLocal.mock.calls)
      expect(changes.conflictCopies).toEqual([])
    for (const state of [...run.saved, result.state])
      expect(state.documents.card?.fields['/budget']).toBeUndefined()
  })

  it('retries an offline erasure before sending any content and skips ids the server already knows', async () => {
    const run = device(card)
    const counts: number[] = []
    run.options.reportPending = count => counts.push(count)
    run.options.erased = new Set(['budget', 'lost'])
    run.erase.mockRejectedValueOnce(new Error('offline'))
    await expect(synchronizeMemoryDocuments(run.options)).rejects.toThrow('offline')
    expect(run.push).not.toHaveBeenCalled()
    expect(run.applyLocal).not.toHaveBeenCalled()

    await synchronizeMemoryDocuments(run.options)
    expect(run.erase.mock.calls).toEqual([[['lost']], [['lost']]])
    expect(counts).toEqual([1, 1, 0])
    expect(run.applyErased).not.toHaveBeenCalled()
    expect(run.push).toHaveBeenCalledTimes(1)
  })

  it('does not send another batch under a new account after an in-flight erasure', async () => {
    const run = device(card)
    const ids = Array.from({ length: 1002 }, (_, index) => `item-${index}`)
    run.options.erased = new Set(ids)
    let current = true
    run.options.isCurrent = () => current
    run.erase.mockImplementationOnce(async () => {
      current = false
    })

    await synchronizeMemoryDocuments(run.options)

    expect(run.erase).toHaveBeenCalledTimes(1)
    expect(run.erase).toHaveBeenCalledWith(ids.slice(0, 1000))
    expect(run.applyLocal).not.toHaveBeenCalled()
    expect(run.push).not.toHaveBeenCalled()
  })

  it('removes an unchanged memory on a device that was offline', async () => {
    const run = device({ ...card, revision: 2, fields: card.fields.slice(1) })
    run.options.readLocal = () => ({ card: { '/date': date, '/budget': budget } })

    await synchronizeMemoryDocuments(run.options)

    expect(run.applyErased).toHaveBeenCalledWith(['budget'])
    expect(run.push).not.toHaveBeenCalled()
    expect(run.erase).not.toHaveBeenCalled()
    expect(run.saved.at(-1)?.documents.card.fields).toEqual({ '/date': { revision: 1, value: date } })
  })

  it('does not clear or upload records after the caller switches accounts', async () => {
    const run = device(card)
    run.options.erased = new Set(['local'])
    let switched = false
    run.options.isCurrent = () => !switched
    run.erasedIds.mockImplementation(async () => {
      switched = true
      return ['budget']
    })
    await synchronizeMemoryDocuments(run.options)
    expect(run.applyErased).not.toHaveBeenCalled()
    expect(run.applyLocal).not.toHaveBeenCalled()
    expect(run.erase).not.toHaveBeenCalled()
    expect(run.push).not.toHaveBeenCalled()
    expect(run.saved).toEqual([])
  })

  it('aborts when the device cannot verify remote erasures', async () => {
    const run = device(card)
    run.erasedIds.mockRejectedValueOnce(new Error('offline'))
    await expect(synchronizeMemoryDocuments(run.options)).rejects.toThrow('offline')
    expect(run.applyLocal).not.toHaveBeenCalled()
    expect(run.push).not.toHaveBeenCalled()
  })
})
