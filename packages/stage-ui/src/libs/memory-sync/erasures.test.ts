import type { DocumentMirrorRecord } from '../account-sync/document-feed'
import type { DocumentSyncClient, RemoteDocument, SyncState } from '../document-sync'
import type { SynchronizeMemoryOptions } from './erasures'

import { describe, expect, it, vi } from 'vitest'

import { createMemoryErasureClient, createMemorySyncClient, synchronizeMemoryDocuments } from './erasures'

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
    expect(headers.get('X-AIRI-Memory-Protocol')).toBe('2')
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
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ ids: ['budget'] }) })
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('X-AIRI-Memory-Protocol')).toBe('2')
    await expect(client.erasedIds()).rejects.toThrow()
    await expect(client.erase(['budget'])).rejects.toThrow('HTTP 403')
  })
})

describe('synchronizeMemoryDocuments', () => {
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
