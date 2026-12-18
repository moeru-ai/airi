import type { SyncFile } from '@proj-airi/server-sdk-shared/v2'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { displayModelPreviewsRepo } from '../../database/repos/display-model-previews.repo'
import { displayModelPreviewFileAdapter } from './display-model-previews'

const records = vi.hoisted(() => new Map<string, unknown>())

// Node has no IndexedDB. The `device` mount reads and writes `records` instead.
vi.mock('../../database/storage', async (importOriginal) => {
  const { createStorage } = await import('unstorage')
  const storage = createStorage()
  const read = (key: string) => records.has(key) ? { ...records.get(key) as object } : null
  storage.mount('device', {
    name: 'device-records',
    hasItem: key => records.has(key),
    getItem: read,
    getItemRaw: read,
    setItemRaw: (key, value) => {
      records.set(key, value)
    },
    removeItem: (key) => {
      records.delete(key)
    },
    getKeys: () => [...records.keys()],
    clear: () => records.clear(),
  })
  return { ...await importOriginal<typeof import('../../database/storage')>(), storage }
})

function storeModel(id: string, fields: Record<string, unknown>) {
  records.set(id, { format: 'vrm', file: new File(['model'], `${id}.vrm`), name: id, importedAt: 1, ...fields })
}

function previewFile(localId: string): SyncFile {
  return {
    id: localId,
    kind: 'display-model-preview',
    name: localId,
    contentType: 'image/webp',
    byteSize: 3,
    sha256: 'abc',
    revision: 1,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    deletedAt: null,
  }
}

describe('displayModelPreviewFileAdapter', () => {
  beforeEach(() => {
    records.clear()
  })

  it('lists only the previews of the models that the account holds', async () => {
    storeModel('display-model-mine', { cloudOwnerId: 'owner', previewImage: 'data:image/png;base64,AA==' })
    storeModel('display-model-other', { cloudOwnerId: 'other', previewImage: 'data:image/png;base64,AA==' })
    storeModel('display-model-device', { previewImage: 'data:image/png;base64,AA==' })

    const entries = await displayModelPreviewFileAdapter.list('owner')

    expect(entries.map(entry => entry.localId)).toEqual(['display-model-mine'])
  })

  it('lists a stored preview once, and the local model wins over it', async () => {
    storeModel('display-model-local', { cloudOwnerId: 'owner', previewImage: 'data:image/png;base64,AA==' })
    await displayModelPreviewsRepo.save({ modelId: 'display-model-local', name: 'local', accountOwnerId: 'owner' })
    await displayModelPreviewsRepo.save({ modelId: 'display-model-remote', name: 'remote', accountOwnerId: 'owner' })

    const entries = await displayModelPreviewFileAdapter.list('owner')

    expect(entries.map(entry => entry.localId).sort()).toEqual(['display-model-local', 'display-model-remote'])
    // A preview whose bytes did not download yet has nothing to send.
    expect(await entries.find(entry => entry.localId === 'display-model-remote')!.readBytes()).toBeUndefined()
  })

  // https://github.com/moeru-ai/airi/pull/3880
  // ROOT CAUSE:
  // A device kept the preview of a model when it removed the local copy. The preview had not reached the account yet,
  // and the adapter never sent a stored preview, so other devices never got it.
  it('sends a kept preview that the account does not have yet', async () => {
    const file = new Blob(['png'], { type: 'image/png' })
    await displayModelPreviewsRepo.save({ modelId: 'display-model-kept', name: 'kept', accountOwnerId: 'owner', file })

    const [entry] = await displayModelPreviewFileAdapter.list('owner')

    expect(await entry.readBytes()).toBeInstanceOf(Blob)
  })

  it('keeps downloaded bytes when the feed renames the preview, and removes only the previews of its account', async () => {
    await displayModelPreviewFileAdapter.applyRemote(previewFile('display-model-a'), 'display-model-a', 'owner')
    await displayModelPreviewFileAdapter.storeBytes('display-model-a', new Blob(['png']), { kind: 'display-model-preview', localId: 'display-model-a', revision: 1, name: 'a', sha256: 'abc' })
    await displayModelPreviewFileAdapter.applyRemote({ ...previewFile('display-model-a'), name: 'renamed', revision: 2 }, 'display-model-a', 'owner')

    const stored = await displayModelPreviewsRepo.get('display-model-a')
    expect(stored?.name).toBe('renamed')
    expect(stored?.file).toBeInstanceOf(Blob)

    await displayModelPreviewFileAdapter.removeRemote('display-model-a', 'other')
    expect(await displayModelPreviewsRepo.get('display-model-a')).toBeDefined()
    await displayModelPreviewFileAdapter.removeRemote('display-model-a', 'owner')
    expect(await displayModelPreviewsRepo.get('display-model-a')).toBeUndefined()
  })
})
