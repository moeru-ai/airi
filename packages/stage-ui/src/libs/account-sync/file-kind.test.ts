import type { SyncFile } from '@proj-airi/server-sdk-shared/v2'

import type { AccountFileClient } from './file-client'
import type { AccountFileAdapter, AccountFileDeletion, AccountFileDirectory, AccountFileStore, AccountFileTransport } from './file-kind'

import { SyncChangeSetSchema } from '@proj-airi/server-sdk-shared/v2'
import { parse } from 'valibot'
import { describe, expect, it, vi } from 'vitest'

import { AccountSyncRequestError } from './client'
import { createAccountFileDownloader, createAccountFileSyncKind, decodeAccountFileId, encodeAccountFileId } from './file-kind'

const context = { userId: 'owner', isCurrent: () => true }

function fileOf(localId: string, fields: Partial<SyncFile> = {}): SyncFile {
  return {
    id: encodeAccountFileId(localId)!,
    kind: 'backdrop',
    name: localId,
    contentType: 'image/png',
    byteSize: 3,
    sha256: 'abc',
    metadata: null,
    revision: 1,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    deletedAt: null,
    ...fields,
  }
}

function setup() {
  let directory: AccountFileDirectory = { files: {}, uploads: {} }
  let deletions: AccountFileDeletion[] = []
  const store: AccountFileStore = {
    getDirectory: async () => structuredClone(directory),
    updateDirectory: async (_accountId, change) => {
      directory = change(structuredClone(directory))
    },
    clearDirectory: async () => {
      directory = { files: {}, uploads: {} }
    },
    listDeletions: async () => [...deletions],
    removeDeletion: async (deletion) => {
      deletions = deletions.filter(item => item.kind !== deletion.kind || item.localId !== deletion.localId)
    },
  }

  const local = new Map<string, { name: string, bytes?: Blob, metadata?: Record<string, unknown> }>()
  const adapter = {
    kind: 'backdrop',
    list: vi.fn<AccountFileAdapter['list']>(async () => [...local].map(([localId, entry]) => ({
      localId,
      name: entry.name,
      metadata: entry.metadata,
      readBytes: async () => entry.bytes,
    }))),
    applyRemote: vi.fn<AccountFileAdapter['applyRemote']>(async (file, localId) => {
      local.set(localId, { ...local.get(localId), name: file.name, metadata: file.metadata ?? undefined })
    }),
    removeRemote: vi.fn<AccountFileAdapter['removeRemote']>(async (localId) => {
      local.delete(localId)
    }),
    markUploaded: vi.fn<AccountFileAdapter['markUploaded']>(async () => {}),
    storeBytes: vi.fn<AccountFileAdapter['storeBytes']>(async (localId, bytes) => {
      local.set(localId, { ...local.get(localId)!, bytes })
    }),
  } satisfies AccountFileAdapter

  const client = {
    reserveUpload: vi.fn<AccountFileClient['reserveUpload']>(async () => ({ uploadId: 'upload-1', method: 'PUT', url: 'https://example.com/upload', headers: {} })),
    completeUpload: vi.fn<AccountFileClient['completeUpload']>(async () => fileOf('background-1')),
    createDownload: vi.fn<AccountFileClient['createDownload']>(async () => ({ url: 'https://example.com/file', byteSize: 3, sha256: 'abc' })),
    update: vi.fn<AccountFileClient['update']>(async (id, update, revision) => fileOf(decodeAccountFileId(id)!, { ...update, revision: revision + 1 })),
    remove: vi.fn<AccountFileClient['remove']>(async () => {}),
  } satisfies AccountFileClient

  const transport: AccountFileTransport = {
    put: vi.fn(async () => {}),
    download: vi.fn(async () => new Blob(['abc'], { type: 'image/png' })),
    sha256: async () => 'abc',
  }

  const kind = createAccountFileSyncKind({ client, store, adapters: [adapter], isEnabled: () => true, transport })
  return {
    kind,
    client,
    adapter,
    transport,
    store,
    local,
    directory: () => directory,
    addDeletion: (localId: string) => {
      deletions.push({ kind: 'backdrop', localId })
    },
    deletions: () => deletions,
  }
}

describe('account file ids', () => {
  it('gives each local id one account id and reads it back', () => {
    for (const localId of ['background-abc', 'mmd-motion-x_y', 'user:名前'])
      expect(decodeAccountFileId(encodeAccountFileId(localId)!)).toBe(localId)
    expect(encodeAccountFileId('background-abc')).toMatch(/^[\w-]+$/)
  })

  it('refuses a local id that is too long for the account', () => {
    expect(encodeAccountFileId('x'.repeat(200))).toBeUndefined()
  })
})

describe('createAccountFileSyncKind', () => {
  it('uploads a local file that the account lacks and records it', async () => {
    const { kind, client, adapter, transport, local, directory } = setup()
    local.set('background-1', { name: 'Sky', bytes: new Blob(['abc'], { type: 'image/png' }) })

    const result = await kind.push(context)

    expect(result).toEqual({ pending: 0, refused: [] })
    expect(client.reserveUpload).toHaveBeenCalledWith(expect.objectContaining({ id: encodeAccountFileId('background-1'), kind: 'backdrop', name: 'Sky', contentType: 'image/png', byteSize: 3, sha256: 'abc' }))
    expect(transport.put).toHaveBeenCalledOnce()
    expect(client.completeUpload).toHaveBeenCalledWith('upload-1')
    expect(adapter.markUploaded).toHaveBeenCalledWith('background-1', 'owner')
    expect(directory().files[encodeAccountFileId('background-1')!]).toMatchObject({ localId: 'background-1', revision: 1 })
    expect(directory().uploads).toEqual({})
  })

  it('keeps the request id of an upload that failed, so a retry reserves nothing twice', async () => {
    const { kind, client, local } = setup()
    local.set('background-1', { name: 'Sky', bytes: new Blob(['abc']) })
    client.completeUpload.mockRejectedValueOnce(new Error('offline'))

    await expect(kind.push(context)).rejects.toThrow('offline')
    await kind.push(context)

    const [first, second] = client.reserveUpload.mock.calls.map(([input]) => input.requestId)
    expect(second).toBe(first)
  })

  it('reports a file that the account refuses and goes on', async () => {
    const { kind, client, local } = setup()
    local.set('background-1', { name: 'Large', bytes: new Blob(['abc']) })
    local.set('background-2', { name: 'Small', bytes: new Blob(['abc']) })
    client.reserveUpload.mockRejectedValueOnce(new AccountSyncRequestError(413, 'ACCOUNT_FILE_TOO_LARGE', 'too large'))

    const result = await kind.push(context)

    expect(result.refused).toEqual([{ id: 'background-1', reason: 'too-large' }])
    expect(client.reserveUpload).toHaveBeenCalledTimes(2)
  })

  it('throws a failure that can pass', async () => {
    const { kind, client, local } = setup()
    local.set('background-1', { name: 'Sky', bytes: new Blob(['abc']) })
    client.reserveUpload.mockRejectedValueOnce(new AccountSyncRequestError(503, undefined, 'unavailable'))

    await expect(kind.push(context)).rejects.toThrow('unavailable')
  })

  it('writes a new file of the account as a local entry, once', async () => {
    const { kind, adapter, local, directory } = setup()
    const file = fileOf('background-9', { name: 'Beach' })

    await kind.apply({ chats: [], messages: [], files: [file] }, context, 'page')
    await kind.apply({ chats: [], messages: [], files: [file] }, context, 'page')

    expect(adapter.applyRemote).toHaveBeenCalledOnce()
    expect(local.get('background-9')?.name).toBe('Beach')
    expect(directory().files[file.id]).toMatchObject({ revision: 1, name: 'Beach' })
  })

  it('keeps a local rename over a rename of another device, and sends it with the new revision', async () => {
    const { kind, adapter, client, local } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1', { name: 'Old' })] }, context, 'page')
    local.set('background-1', { name: 'Mine' })
    adapter.applyRemote.mockClear()

    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1', { name: 'Theirs', revision: 2 })] }, context, 'page')
    await kind.push(context)

    expect(adapter.applyRemote).not.toHaveBeenCalled()
    expect(client.update).toHaveBeenCalledWith(encodeAccountFileId('background-1'), { name: 'Mine', metadata: null }, 2)
  })

  it('uploads the metadata of a file, and sends a later local change of it', async () => {
    const { kind, client, local, directory } = setup()
    local.set('background-1', { name: 'Sky', bytes: new Blob(['abc'], { type: 'image/png' }), metadata: { emotions: ['happy'] } })
    client.completeUpload.mockResolvedValueOnce(fileOf('background-1', { name: 'Sky', metadata: { emotions: ['happy'] } }))

    await kind.push(context)
    expect(client.reserveUpload).toHaveBeenCalledWith(expect.objectContaining({ metadata: { emotions: ['happy'] } }))
    expect(directory().files[encodeAccountFileId('background-1')!].metadata).toEqual({ emotions: ['happy'] })

    // The same metadata sends nothing.
    await kind.push(context)
    expect(client.update).not.toHaveBeenCalled()

    local.set('background-1', { ...local.get('background-1')!, metadata: { emotions: ['sad'] } })
    await kind.push(context)
    expect(client.update).toHaveBeenCalledWith(encodeAccountFileId('background-1'), { name: 'Sky', metadata: { emotions: ['sad'] } }, 1)
    expect(directory().files[encodeAccountFileId('background-1')!]).toMatchObject({ revision: 2, metadata: { emotions: ['sad'] } })
  })

  it('reads a directory record without metadata as a file without metadata', async () => {
    const { kind, client, local, store } = setup()
    const file = fileOf('background-1', { name: 'Sky' })
    await store.updateDirectory('owner', () => ({ files: { [file.id]: { kind: 'backdrop', localId: 'background-1', revision: 1, name: 'Sky', sha256: 'abc' } }, uploads: {} }))
    local.set('background-1', { name: 'Sky' })

    await kind.push(context)

    expect(client.update).not.toHaveBeenCalled()
  })

  it('writes the metadata change of another device to the local entry', async () => {
    const { kind, adapter, local } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1', { metadata: { emotions: ['happy'] } })] }, context, 'page')
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1', { metadata: { emotions: ['sad'] }, revision: 2 })] }, context, 'page')

    expect(adapter.applyRemote).toHaveBeenCalledTimes(2)
    expect(local.get('background-1')?.metadata).toEqual({ emotions: ['sad'] })
  })

  it('deletes a file only for a deletion record of this device', async () => {
    const { kind, client, local, directory, addDeletion, deletions } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1'), fileOf('background-2')] }, context, 'page')
    local.clear()
    addDeletion('background-1')

    await kind.push(context)

    expect(client.remove).toHaveBeenCalledOnce()
    expect(client.remove).toHaveBeenCalledWith(encodeAccountFileId('background-1'), 1)
    expect(Object.values(directory().files).map(file => file.localId)).toEqual(['background-2'])
    expect(deletions()).toEqual([])
  })

  it('sends in the same push a deletion that an upload records, for example of the version that it replaced', async () => {
    const { kind, client, adapter, local, addDeletion } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-old')] }, context, 'page')
    local.clear()
    local.set('background-1', { name: 'Sky', bytes: new Blob(['abc']) })
    adapter.markUploaded.mockImplementationOnce(async () => addDeletion('background-old'))

    await kind.push(context)

    expect(client.remove).toHaveBeenCalledWith(encodeAccountFileId('background-old'), 1)
  })

  it('keeps a deletion record that conflicts with a change of another device for the next run', async () => {
    const { kind, client, addDeletion, deletions } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1')] }, context, 'page')
    addDeletion('background-1')
    client.remove.mockRejectedValueOnce(new AccountSyncRequestError(409, undefined, 'changed'))

    const result = await kind.push(context)

    expect(result.pending).toBe(1)
    expect(deletions()).toHaveLength(1)
  })

  it('removes a local entry that another device deleted, and only drops the record of a local deletion', async () => {
    const { kind, adapter, addDeletion, deletions } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1'), fileOf('background-2')] }, context, 'page')
    addDeletion('background-2')

    await kind.apply({
      chats: [],
      messages: [],
      files: [
        fileOf('background-1', { revision: 2, deletedAt: '2026-12-18T01:00:00.000Z' }),
        fileOf('background-2', { revision: 2, deletedAt: '2026-12-18T01:00:00.000Z' }),
      ],
    }, context, 'page')

    expect(adapter.removeRemote).toHaveBeenCalledOnce()
    expect(adapter.removeRemote).toHaveBeenCalledWith('background-1', 'owner')
    expect(deletions()).toEqual([])
  })

  it('writes nothing after the account changed', async () => {
    const { kind, adapter, directory } = setup()

    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1')] }, { userId: 'owner', isCurrent: () => false }, 'page')

    expect(adapter.applyRemote).not.toHaveBeenCalled()
    expect(directory().files).toEqual({})
  })
})

describe('createAccountFileDownloader', () => {
  it('downloads the bytes of a listed file once for two calls, and stores them', async () => {
    const { kind, store, client, adapter, transport } = setup()
    await kind.apply({ chats: [], messages: [], files: [fileOf('background-1')] }, context, 'page')
    const downloader = createAccountFileDownloader({ client, store, adapters: [adapter], transport })

    const [first, second] = await Promise.all([
      downloader.fetchBytes('owner', 'backdrop', 'background-1', () => true),
      downloader.fetchBytes('owner', 'backdrop', 'background-1', () => true),
    ])

    expect(first).toBe(second)
    expect(transport.download).toHaveBeenCalledOnce()
    expect(adapter.storeBytes).toHaveBeenCalledWith('background-1', first, expect.objectContaining({ localId: 'background-1' }))
  })

  it('downloads nothing for a file that the account does not list', async () => {
    const { store, client, adapter, transport } = setup()
    const downloader = createAccountFileDownloader({ client, store, adapters: [adapter], transport })

    expect(await downloader.fetchBytes('owner', 'backdrop', 'background-1', () => true)).toBeUndefined()
    expect(client.createDownload).not.toHaveBeenCalled()
  })
})

describe('the files of a change set', () => {
  // A new kind of file reached the feed of a client from before the kind. The client refused the whole page, so its
  // sync stopped for every kind of data.
  it('skips a file of a kind that the client does not know, and keeps the known files', () => {
    const known = fileOf('background-1')
    const changes = parse(SyncChangeSetSchema, { files: [{ ...fileOf('later-1'), kind: 'a-later-kind' }, known] })

    expect(changes.files).toEqual([known])
  })

  it('still refuses a file of a known kind with a broken field', () => {
    expect(() => parse(SyncChangeSetSchema, { files: [{ ...fileOf('background-1'), revision: 'one' }] })).toThrow()
  })
})
