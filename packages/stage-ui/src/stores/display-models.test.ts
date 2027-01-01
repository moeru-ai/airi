import type { Session, User } from 'better-auth'

import type { CloudDisplayModel } from '../services/display-model-sync'

import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TransferRequestError } from '../libs/file-transfer/request-error'
import { downloadVerified, putToTarget } from '../libs/file-transfer/transfer'
import { completeDisplayModelPreview, completeDisplayModelUpload, deleteCloudDisplayModel, listCloudDisplayModels, renameCloudDisplayModel, requestDisplayModelDownload, reserveDisplayModelPreview, reserveDisplayModelUpload } from '../services/display-model-sync'
import { useAuthStore } from './auth'
import { useDisplayModelCloudStore } from './display-model-cloud'
import { DisplayModelFormat, useDisplayModelsStore } from './display-models'
import { useSettingsStageModel } from './settings/stage-model'
import { useSyncPreferencesStore } from './sync-preferences'

const records = vi.hoisted(() => new Map<string, unknown>())
const listDeviceKeys = vi.hoisted(() => vi.fn(() => [...records.keys()]))

// Node has no IndexedDB. The `device` mount reads and writes `records` instead.
// IndexedDB returns a copy of each record, so a change is not visible until a write.
vi.mock('../database/storage', async (importOriginal) => {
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
    getKeys: listDeviceKeys,
    clear: () => records.clear(),
  })
  return { ...await importOriginal<typeof import('../database/storage')>(), storage }
})

const cloudModel: CloudDisplayModel = {
  id: 'display-model-cloud',
  format: 'live2d-zip',
  name: 'Cloud model',
  originalFilename: 'cloud.zip',
  byteSize: 5,
  sha256: 'checksum',
  revision: 1,
  createdAt: '2026-10-14T00:00:00.000Z',
  updatedAt: '2026-10-14T00:00:00.000Z',
  deletedAt: null,
}

vi.mock('../services/display-model-sync', () => ({
  listCloudDisplayModels: vi.fn(),
  deleteCloudDisplayModel: vi.fn(async () => {}),
  requestDisplayModelDownload: vi.fn(async () => ({ url: 'https://storage.test/model.zip', byteSize: 5, sha256: 'checksum' })),
  renameCloudDisplayModel: vi.fn(),
  reserveDisplayModelPreview: vi.fn(),
  completeDisplayModelPreview: vi.fn(),
  requestDisplayModelPreviewDownload: vi.fn(),
  reserveDisplayModelUpload: vi.fn(),
  completeDisplayModelUpload: vi.fn(),
}))

// Node has no canvas. The encoder returns fixed bytes, and the ThumbHash is a fixed value.
vi.mock('../libs/display-model-preview', () => ({
  encodeDisplayModelPreview: vi.fn(async () => new Blob(['webp'], { type: 'image/webp' })),
}))

vi.mock('../libs/chat-sync/image-thumbnail', () => ({
  createImageThumbnail: vi.fn(async () => ({ hash: 'AAAAAAAAAAAAAAAAAAAAAAAA', width: 3, height: 4 })),
  decodeImageThumbnail: vi.fn(() => undefined),
}))

vi.mock('../libs/file-transfer/transfer', () => ({
  downloadVerified: vi.fn(async () => new Blob(['model'])),
  putToTarget: vi.fn(async () => {}),
  sha256Hex: vi.fn(async () => 'checksum'),
}))

function signIn(id: string) {
  const user: User = { id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) }
  const session: Session = { id: `session-${id}`, token: 'token', userId: id, expiresAt: new Date('2027-01-01T00:00:00.000Z'), createdAt: new Date(0), updatedAt: new Date(0) }
  const auth = useAuthStore()
  auth.user = user
  auth.session = session
}

/** Signs in, turns on model sync, and waits until the account directory is loaded. */
async function startCloudSync() {
  signIn('owner-a')
  useSyncPreferencesStore().setEnabled('characters', true)
  const store = useDisplayModelsStore()
  // The preview renderers need `window` and fail to load in Node. Sync starts before they load.
  await expect(store.initialize()).rejects.toThrow('window is not defined')
  await vi.waitFor(() => expect(store.cloudModels).toHaveLength(1))
  return store
}

describe('display models store', () => {
  let activePinia: ReturnType<typeof createPinia> | undefined

  beforeEach(() => {
    activePinia = createPinia()
    setActivePinia(activePinia)
    vi.clearAllMocks()
    records.clear()
    vi.mocked(listCloudDisplayModels).mockReset().mockResolvedValue([cloudModel])
    // Signing in refreshes Flux credits. Keep that request off the network.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
  })

  afterEach(() => {
    if (activePinia) {
      disposePinia(activePinia)
      activePinia = undefined
    }
    vi.unstubAllGlobals()
  })

  it('resolves newly imported display models from memory before IndexedDB', async () => {
    const store = useDisplayModelsStore()
    const model = {
      id: 'display-model-pending-idb-write',
      format: DisplayModelFormat.Live2dZip,
      type: 'file' as const,
      file: new File(['model'], 'model.zip'),
      name: 'model.zip',
      importedAt: 1,
    }

    store.displayModels = [model]

    const resolved = await store.getDisplayModel(model.id)

    expect(resolved).toEqual(model)
  })

  it('downloads a cloud model once when two callers pick it at the same time', async () => {
    const store = await startCloudSync()

    const [first, second] = await Promise.all([
      store.ensureDisplayModelAvailable(cloudModel.id),
      store.ensureDisplayModelAvailable(cloudModel.id),
    ])

    expect(first).toBe(second)
    expect(first).toMatchObject({ cloudOwnerId: 'owner-a' })
    expect(requestDisplayModelDownload).toHaveBeenCalledTimes(1)
    expect(downloadVerified).toHaveBeenCalledTimes(1)
    expect(store.displayModels.filter(model => model.id === cloudModel.id)).toHaveLength(1)
  })

  it('drops a download when the account signs out before it finishes', async () => {
    vi.mocked(downloadVerified).mockImplementationOnce((_source, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason))
    }))
    const store = await startCloudSync()

    const download = store.ensureDisplayModelAvailable(cloudModel.id)
    await vi.waitFor(() => expect(downloadVerified).toHaveBeenCalledTimes(1))
    useAuthStore().user = null

    await expect(download).rejects.toThrow()
    expect(store.displayModels.some(model => model.id === cloudModel.id)).toBe(false)
    expect(records.has(cloudModel.id)).toBe(false)
    expect(store.syncErrors).toEqual({})
  })

  // The model files belong to the device, and every profile of the device shares them. An account switch opens
  // another profile, so the list and the direct lookup do not hide the files that another account downloaded.
  it('resolves a model that another account downloaded on this device', async () => {
    signIn('owner-b')
    const store = useDisplayModelsStore()
    const model = {
      id: 'display-model-private',
      format: DisplayModelFormat.Live2dZip,
      type: 'file' as const,
      file: new File(['model'], 'model.zip'),
      name: 'model.zip',
      importedAt: 1,
      cloudOwnerId: 'owner-a',
    }
    records.set(model.id, model)

    await expect(store.getDisplayModel(model.id)).resolves.toMatchObject({ id: model.id, cloudOwnerId: 'owner-a' })
    expect(store.displayModels.some(item => item.id === model.id)).toBe(true)
  })

  it('reports a model as deleted only when the account does not keep it', async () => {
    const store = await startCloudSync()
    const deleted = vi.fn()
    store.onDisplayModelsDeleted(deleted)

    await store.removeDisplayModel(cloudModel.id)
    await store.removeDisplayModel('display-model-local')

    expect(deleted.mock.calls).toEqual([[['display-model-local']]])
  })

  it('reports a model that is deleted from the account', async () => {
    const store = await startCloudSync()
    const deleted = vi.fn()
    store.onDisplayModelsDeleted(deleted)
    vi.mocked(listCloudDisplayModels)
      .mockResolvedValueOnce([{ ...cloudModel, revision: 2 }])
      .mockResolvedValue([{ ...cloudModel, revision: 3, deletedAt: '2026-10-15T00:00:00.000Z' }])

    await store.deleteCloudDisplayModel(cloudModel.id)

    // The first run reads the revision that another device can have changed.
    expect(deleteCloudDisplayModel).toHaveBeenCalledWith(cloudModel.id, 2)
    expect(deleted).toHaveBeenCalledWith([cloudModel.id])
    expect(store.cloudModels).toEqual([])
  })

  it('loads stored models once when several callers initialize at the same time', async () => {
    const store = useDisplayModelsStore()

    await Promise.all([
      store.loadDisplayModelsFromIndexedDB(),
      store.loadDisplayModelsFromIndexedDB(),
      store.loadDisplayModelsFromIndexedDB(),
    ])

    expect(listDeviceKeys).toHaveBeenCalledTimes(1)
  })

  describe('reconciliation', () => {
    const modelId = 'display-model-x'
    const directoryEntry = (overrides: Partial<CloudDisplayModel> = {}): CloudDisplayModel => ({ ...cloudModel, id: modelId, format: 'vrm', name: 'x.vrm', originalFilename: 'x.vrm', ...overrides })
    const record = (overrides = {}) => ({ id: modelId, format: DisplayModelFormat.VRM, type: 'file', file: new File(['m'], 'x.vrm'), name: 'x.vrm', importedAt: 1, ...overrides })
    const target = (uploadId: string) => ({ uploadId, method: 'PUT' as const, url: `https://storage.test/${uploadId}`, headers: {} })
    const flush = () => new Promise(resolve => setTimeout(resolve, 20))

    async function startWithModel(overrides = {}, directory: CloudDisplayModel[] = []) {
      records.set(modelId, record(overrides))
      vi.mocked(listCloudDisplayModels).mockResolvedValue(directory)
      signIn('owner-a')
      useSyncPreferencesStore().setEnabled('characters', true)
      const store = useDisplayModelsStore()
      await store.initialize().catch(() => {})
      await vi.waitFor(() => expect(useDisplayModelCloudStore().directoryLoaded).toBe(true))
      await store.loadDisplayModelsFromIndexedDB()
      return store
    }

    it('reuses the reservation when an upload was stored and completion failed', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload).mockImplementation(async input => target(input.requestId))
      const written = new Set<string>()
      vi.mocked(putToTarget).mockImplementation(async (_blob, uploadTarget) => {
        if (written.has(uploadTarget.url))
          throw new TransferRequestError(412, 'The object already exists')
        written.add(uploadTarget.url)
      })
      vi.mocked(completeDisplayModelUpload).mockRejectedValueOnce(new Error('network')).mockResolvedValue(directoryEntry())

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))
      const firstRequest = vi.mocked(reserveDisplayModelUpload).mock.calls[0][0].requestId
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      await store.uploadDisplayModel(modelId)

      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))
      expect(vi.mocked(reserveDisplayModelUpload).mock.calls.map(([input]) => input.requestId)).toEqual([firstRequest, firstRequest])
      expect(completeDisplayModelUpload).toHaveBeenCalledTimes(2)
      expect(store.syncErrors).toEqual({})
    })

    it('starts a new reservation after the saved one expires', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload).mockImplementation(async input => target(input.requestId))
      vi.mocked(putToTarget).mockResolvedValue(undefined)
      vi.mocked(completeDisplayModelUpload)
        .mockRejectedValueOnce(new TransferRequestError(410, 'The reservation expired'))
        .mockResolvedValue(directoryEntry())

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      await store.uploadDisplayModel(modelId)

      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))
      const [[first], [second]] = vi.mocked(reserveDisplayModelUpload).mock.calls
      expect(second.requestId).not.toBe(first.requestId)
    })

    it('keeps a local rename after the server trims the original name and the completion response is lost', async () => {
      const store = await startWithModel({ name: ' x.vrm ' })
      const directory = directoryEntry()
      vi.mocked(reserveDisplayModelUpload).mockResolvedValueOnce(target('upload-completed')).mockResolvedValue(null)
      vi.mocked(putToTarget).mockResolvedValue(undefined)
      vi.mocked(completeDisplayModelUpload).mockRejectedValueOnce(new Error('network'))

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))

      records.set(modelId, record({ name: 'Renamed model' }))
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directory])
      vi.mocked(renameCloudDisplayModel).mockResolvedValue({ ...directory, name: 'Renamed model' })
      await store.uploadDisplayModel(modelId)

      await vi.waitFor(() => expect(records.get(modelId)).toMatchObject({ name: 'Renamed model', syncedName: 'Renamed model' }))
      expect(renameCloudDisplayModel).toHaveBeenCalledWith(modelId, 'Renamed model', directory.revision, expect.any(AbortSignal))
    })

    it('reports the sent percent of a running upload and drops it when the upload ends', async () => {
      const store = await startWithModel({ file: new File(['0123456789'], 'x.vrm') })
      vi.mocked(reserveDisplayModelUpload).mockResolvedValue(target('upload-progress'))
      let finishPut!: () => void
      vi.mocked(putToTarget).mockImplementation((_blob, _uploadTarget, options) => new Promise((resolve) => {
        options?.onProgress?.(3)
        finishPut = resolve
      }))
      vi.mocked(completeDisplayModelUpload).mockResolvedValue(directoryEntry())

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.uploadProgress[modelId]).toBe(30))
      expect(store.syncStatuses[modelId]).toBe('uploading')

      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      finishPut()
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))
      expect(store.uploadProgress).toEqual({})
    })

    it('drops the percent of a failed upload', async () => {
      const store = await startWithModel({ file: new File(['0123456789'], 'x.vrm') })
      vi.mocked(reserveDisplayModelUpload).mockResolvedValue(target('upload-fails'))
      vi.mocked(putToTarget).mockImplementation(async (_blob, _uploadTarget, options) => {
        options?.onProgress?.(5)
        throw new Error('Upload failed with status 500')
      })

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))

      expect(store.uploadProgress).toEqual({})
    })

    it('reuses the request on the next synchronization after a reservation timeout', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload).mockRejectedValueOnce(new DOMException('Reservation timed out', 'TimeoutError')).mockResolvedValue(null)

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      await store.refreshCloudModels()
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))

      expect(reserveDisplayModelUpload).toHaveBeenCalledTimes(2)
      const [[first], [retry]] = vi.mocked(reserveDisplayModelUpload).mock.calls
      expect(retry.requestId).toBe(first.requestId)
    })

    it('uses the corrected name after the server rejects a reservation', async () => {
      const invalidName = 'x'.repeat(201)
      const correctedName = 'Renamed model'
      const store = await startWithModel({ name: invalidName })
      vi.mocked(reserveDisplayModelUpload)
        .mockRejectedValueOnce(new TransferRequestError(400, 'The model name is too long'))
        .mockResolvedValue(null)

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))

      await store.renameDisplayModel(modelId, correctedName)
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry({ name: correctedName })])
      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))

      expect(reserveDisplayModelUpload).toHaveBeenCalledTimes(2)
      const [[first], [retry]] = vi.mocked(reserveDisplayModelUpload).mock.calls
      expect(first.name).toBe(invalidName)
      expect(retry.name).toBe(correctedName)
      expect(retry.requestId).not.toBe(first.requestId)
    })

    it('retries a temporary quota refusal with the same request ID on the next sync', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload)
        .mockRejectedValueOnce(new TransferRequestError(429, 'An earlier upload still holds the quota'))
        .mockResolvedValueOnce(target('upload-retry'))
      vi.mocked(putToTarget).mockResolvedValue(undefined)
      vi.mocked(completeDisplayModelUpload).mockResolvedValueOnce(directoryEntry())

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))
      expect(putToTarget).not.toHaveBeenCalled()

      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      await store.refreshCloudModels()
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))

      expect(reserveDisplayModelUpload).toHaveBeenCalledTimes(2)
      const [[first], [retry]] = vi.mocked(reserveDisplayModelUpload).mock.calls
      expect(retry.requestId).toBe(first.requestId)
      expect(putToTarget).toHaveBeenCalledTimes(1)
      expect(completeDisplayModelUpload).toHaveBeenCalledTimes(1)
    })

    it('does not upload again in the background after a full quota', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload).mockRejectedValue(new TransferRequestError(402, 'The quota is full'))

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))
      await store.refreshCloudModels()
      await flush()

      expect(reserveDisplayModelUpload).toHaveBeenCalledTimes(1)
      expect(store.syncStatuses[modelId]).toBe('failed')
    })

    it('does not fail a finished upload when the next directory read fails', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload).mockResolvedValue(null)
      vi.mocked(listCloudDisplayModels).mockRejectedValue(new Error('flaky'))

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))
    })

    it('uploads a record from an earlier release with its file name', async () => {
      const store = await startWithModel({ id: undefined, type: undefined, name: undefined })
      vi.mocked(reserveDisplayModelUpload).mockResolvedValue(null)

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(reserveDisplayModelUpload).toHaveBeenCalled())

      expect(vi.mocked(reserveDisplayModelUpload).mock.calls[0][0].name).toBe('x.vrm')
      await flush()
      expect(records.has('undefined')).toBe(false)
    })

    it('keeps a rename during an upload and sends it to the account', async () => {
      const store = await startWithModel()
      let finishReservation = (_: null) => {}
      vi.mocked(reserveDisplayModelUpload).mockImplementation(() => new Promise((resolve) => {
        finishReservation = resolve
      }))
      vi.mocked(renameCloudDisplayModel).mockResolvedValue(directoryEntry({ name: 'renamed', revision: 2 }))

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(reserveDisplayModelUpload).toHaveBeenCalled())
      await store.renameDisplayModel(modelId, 'renamed')
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      finishReservation(null)

      await vi.waitFor(() => expect(renameCloudDisplayModel).toHaveBeenCalledWith(modelId, 'renamed', 1, expect.anything()))
      await vi.waitFor(() => expect(records.get(modelId)).toMatchObject({ name: 'renamed', syncedName: 'renamed' }))
      await vi.waitFor(() => expect(store.displayModels.find(model => model.id === modelId)?.name).toBe('renamed'))
    })

    it('refuses a rename from the previous account before its directory clears', async () => {
      const store = await startWithModel({}, [directoryEntry({ id: 'mobile-only' })])
      signIn('owner-b')
      await useDisplayModelCloudStore().renameRemoteModel('owner-a', 'mobile-only', 'changed', 1)
      expect(renameCloudDisplayModel).not.toHaveBeenCalled()
      expect(store.cloudOnlyModels.some(item => item.name === 'changed')).toBe(false)
    })

    it('keeps local edits for the signed-in owner when character sync is off', async () => {
      const store = await startWithModel({ syncedName: 'x.vrm', cloudOwnerId: 'owner-a' }, [directoryEntry()])
      useSyncPreferencesStore().setEnabled('characters', false)
      await useDisplayModelCloudStore().synchronize()
      await store.renameDisplayModel(modelId, 'offline')
      expect(records.get(modelId)).toMatchObject({ name: 'offline', syncedName: 'x.vrm' })

      signIn('owner-b')
      await store.renameDisplayModel(modelId, 'another account')
      expect(records.get(modelId)).toMatchObject({ name: 'offline' })
      expect(renameCloudDisplayModel).not.toHaveBeenCalled()
    })

    it('keeps a cloud rename when an earlier directory read finishes last', async () => {
      const original = directoryEntry({ id: 'mobile-only' })
      const store = await startWithModel({}, [original])
      const cloud = useDisplayModelCloudStore()
      let release!: () => void
      vi.mocked(listCloudDisplayModels).mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve([original])
      }))
      const refresh = cloud.synchronize()
      await vi.waitFor(() => expect(release).toBeDefined())
      const renamed = { ...original, name: 'new', revision: 2 }
      vi.mocked(renameCloudDisplayModel).mockResolvedValueOnce(renamed)
      await store.renameDisplayModel(original.id, renamed.name)
      release()
      await refresh
      expect(store.cloudOnlyModels).toContainEqual(renamed)
    })

    it('ignores a downloaded model rename that returns after an account switch', async () => {
      await startWithModel({ syncedName: 'x.vrm', cloudOwnerId: 'owner-a' }, [directoryEntry()])
      records.set(modelId, record({ name: 'local', syncedName: 'x.vrm', cloudOwnerId: 'owner-a' }))
      vi.mocked(renameCloudDisplayModel).mockImplementationOnce(async () => {
        vi.mocked(listCloudDisplayModels).mockResolvedValue([])
        signIn('owner-b')
        return directoryEntry({ name: 'local', revision: 2 })
      })
      await useDisplayModelCloudStore().synchronize()
      expect(renameCloudDisplayModel).toHaveBeenCalledOnce()
      expect(records.get(modelId)).toMatchObject({ name: 'local', syncedName: 'x.vrm' })
    })

    it('applies a rename from another device to the local copy', async () => {
      const store = await startWithModel({ name: 'old', syncedName: 'old', cloudOwnerId: 'owner-a' }, [directoryEntry({ name: 'new' })])

      await vi.waitFor(() => expect(store.displayModels.find(model => model.id === modelId)?.name).toBe('new'))
      expect(renameCloudDisplayModel).not.toHaveBeenCalled()
    })

    it('takes the account name when both sides renamed the model', async () => {
      const store = await startWithModel({ name: 'local', syncedName: 'old', cloudOwnerId: 'owner-a' }, [directoryEntry({ name: 'remote' })])

      await vi.waitFor(() => expect(store.displayModels.find(model => model.id === modelId)?.name).toBe('remote'))
      expect(renameCloudDisplayModel).not.toHaveBeenCalled()
    })

    it('keeps the local name and reports a rename that the account refuses', async () => {
      vi.mocked(renameCloudDisplayModel).mockRejectedValue(new Error('offline'))
      const store = await startWithModel({ name: 'local', syncedName: 'old', cloudOwnerId: 'owner-a' }, [directoryEntry({ name: 'old' })])

      await vi.waitFor(() => expect(store.syncErrors[modelId]).toBe('offline'))
      expect(store.displayModels.find(model => model.id === modelId)?.name).toBe('local')
    })

    const preview = { sha256: 'checksum', byteSize: 4, thumbnail: { hash: 'AAAAAAAAAAAAAAAAAAAAAAAA', width: 3, height: 4 } }

    it('uploads the preview of a local copy to object storage when the account has none', async () => {
      vi.mocked(reserveDisplayModelPreview).mockResolvedValue(target('preview-upload'))
      vi.mocked(putToTarget).mockResolvedValue(undefined)
      vi.mocked(completeDisplayModelPreview).mockResolvedValue(directoryEntry({ preview, revision: 2 }))
      const store = await startWithModel({ cloudOwnerId: 'owner-a', previewImage: 'data:image/png;base64,AA==' }, [directoryEntry()])

      await vi.waitFor(() => expect(completeDisplayModelPreview).toHaveBeenCalledWith(modelId, 'preview-upload', preview.thumbnail, expect.any(AbortSignal)))
      expect(reserveDisplayModelPreview).toHaveBeenCalledWith(modelId, expect.objectContaining({ contentType: 'image/webp', byteSize: 4, sha256: 'checksum' }), expect.any(AbortSignal))
      expect(putToTarget).toHaveBeenCalledWith(expect.any(Blob), target('preview-upload'), expect.anything())
      await vi.waitFor(() => expect(store.cloudModels.find(model => model.id === modelId)?.preview).toEqual(preview))
    })

    // https://github.com/moeru-ai/airi/pull/3880
    // ROOT CAUSE:
    // A preview request that failed on the network only logged. The account sync saw no pending work, so the preview
    // waited for an unrelated change before the next try.
    it('keeps a preview that failed on the network as pending work, and sends it on the next run', async () => {
      vi.mocked(reserveDisplayModelPreview).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(target('preview-upload'))
      vi.mocked(putToTarget).mockResolvedValue(undefined)
      vi.mocked(completeDisplayModelPreview).mockResolvedValue(directoryEntry({ preview, revision: 2 }))
      const store = await startWithModel({ cloudOwnerId: 'owner-a', previewImage: 'data:image/png;base64,AA==' }, [directoryEntry()])
      const cloud = useDisplayModelCloudStore()

      await vi.waitFor(() => expect(cloud.accountSyncPending).toBe(1))
      await store.refreshCloudModels()

      await vi.waitFor(() => expect(cloud.accountSyncPending).toBe(0))
      expect(reserveDisplayModelPreview).toHaveBeenCalledTimes(2)
      // The retry sends the same request id, so the account reserves nothing twice.
      const [[, first], [, second]] = vi.mocked(reserveDisplayModelPreview).mock.calls
      expect(second.requestId).toBe(first.requestId)
    })

    it('leaves the preview of the account alone', async () => {
      await startWithModel({ cloudOwnerId: 'owner-a', previewImage: 'data:image/png;base64,AA==' }, [directoryEntry({ preview })])
      await flush()

      expect(reserveDisplayModelPreview).not.toHaveBeenCalled()
    })

    it('removes a local copy after a deletion on another device', async () => {
      const store = await startWithModel({ cloudOwnerId: 'owner-a' }, [directoryEntry({ deletedAt: '2026-10-15T00:00:00.000Z' })])

      await vi.waitFor(() => expect(store.displayModels.some(model => model.id === modelId)).toBe(false))
      expect(records.has(modelId)).toBe(false)
    })

    it('reads the directory again after a failed first read', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        vi.mocked(listCloudDisplayModels).mockRejectedValueOnce(new Error('offline')).mockResolvedValue([directoryEntry()])
        signIn('owner-a')
        useSyncPreferencesStore().setEnabled('characters', true)
        const store = useDisplayModelsStore()
        store.initialize().catch(() => {})

        await vi.advanceTimersByTimeAsync(30_000)

        expect(listCloudDisplayModels).toHaveBeenCalledTimes(2)
        expect(store.cloudModels).toHaveLength(1)
      }
      finally {
        vi.useRealTimers()
      }
    })

    it('loads the selected model after a sign-in makes it available', async () => {
      const stage = useSettingsStageModel()
      stage.stageModelSelected = modelId
      await vi.waitFor(() => expect(stage.stageModelUnavailable).toBe(true))

      await startWithModel({ cloudOwnerId: 'owner-a' }, [directoryEntry()])

      await vi.waitFor(() => expect(stage.stageModelUnavailable).toBe(false))
      expect(stage.stageModelSelectedDisplayModel?.id).toBe(modelId)
    })

    it('waits for the first directory read before it reports a selected model as missing', async () => {
      let answerList = (_: CloudDisplayModel[]) => {}
      vi.mocked(listCloudDisplayModels).mockImplementation(() => new Promise((resolve) => {
        answerList = resolve
      }))
      signIn('owner-a')
      useSyncPreferencesStore().setEnabled('characters', true)
      const store = useDisplayModelsStore()
      store.initialize().catch(() => {})

      const available = store.ensureDisplayModelAvailable(cloudModel.id)
      await vi.waitFor(() => expect(listCloudDisplayModels).toHaveBeenCalled())
      answerList([cloudModel])

      await expect(available).resolves.toMatchObject({ id: cloudModel.id })
    })

    // The model files belong to the device. An account switch opens another profile, and that profile lists them too.
    it('keeps the copy of the previous account in the list after an account switch', async () => {
      const store = await startWithModel({ cloudOwnerId: 'owner-a' }, [directoryEntry()])
      expect(store.displayModels.some(model => model.id === modelId)).toBe(true)

      signIn('owner-b')
      // The profile is bound to the first account, so the sync of the second account does not start in it.
      await vi.waitFor(() => expect(useDisplayModelCloudStore().ownerId).not.toBe('owner-a'))

      expect(store.displayModels.some(model => model.id === modelId)).toBe(true)
      await expect(store.getDisplayModel(modelId)).resolves.toMatchObject({ id: modelId, cloudOwnerId: 'owner-a' })
    })

    it('stops reporting a model as cloud-only after another window stored it', async () => {
      const store = await startWithModel({}, [directoryEntry()])
      records.delete(modelId)
      await store.loadDisplayModelsFromIndexedDB()
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('cloud-only'))

      records.set(modelId, record({ cloudOwnerId: 'owner-a' }))
      await store.ensureDisplayModelAvailable(modelId)

      expect(store.syncStatuses[modelId]).toBe('synced')
    })

    // https://github.com/moeru-ai/airi/pull/3343
    // ROOT CAUSE:
    //
    // The account watcher only queued a run, and a directory request can hold the active run.
    // Meanwhile an upload of the previous account sent its next request with the new token.
    //
    // We fixed this by stopping the queue in the same task as the account change.
    it('aborts an upload in the task of an account change, during an active run', async () => {
      const store = await startWithModel()
      let uploadSignal: AbortSignal | undefined
      vi.mocked(reserveDisplayModelUpload).mockImplementation((_input, signal) => {
        uploadSignal = signal
        return new Promise(() => {})
      })
      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(uploadSignal).toBeDefined())
      vi.mocked(listCloudDisplayModels).mockImplementation(() => new Promise(() => {}))
      void store.refreshCloudModels()
      await vi.waitFor(() => expect(listCloudDisplayModels).toHaveBeenCalled())

      signIn('owner-b')

      expect(uploadSignal?.aborted).toBe(true)
    })

    // The queue action can wait for a run, and the session can change before it continues.
    it('does not queue a file of one account for another account', async () => {
      await startWithModel()
      signIn('owner-b')

      await useDisplayModelCloudStore().queueUpload(modelId, 'owner-a')
      await flush()

      expect(reserveDisplayModelUpload).not.toHaveBeenCalled()
      expect(useDisplayModelCloudStore().uploads).toEqual({})
    })

    it('clears the directory of the previous account after a sign-out', async () => {
      const store = await startWithModel({}, [directoryEntry()])
      expect(store.cloudModels).toHaveLength(1)

      useAuthStore().user = null

      await vi.waitFor(() => expect(store.cloudModels).toEqual([]))
      expect(store.cloudOnlyModels).toEqual([])
      expect(useDisplayModelCloudStore().ownerId).toBeUndefined()
    })

    it('runs an upload again after its session expired', async () => {
      const store = await startWithModel()
      vi.mocked(reserveDisplayModelUpload)
        .mockRejectedValueOnce(new TransferRequestError(410, 'expired'))
        .mockResolvedValue(null)

      await store.uploadDisplayModel(modelId)
      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('failed'))
      vi.mocked(listCloudDisplayModels).mockResolvedValue([directoryEntry()])
      await store.refreshCloudModels()

      await vi.waitFor(() => expect(store.syncStatuses[modelId]).toBe('synced'))
    })

    // ROOT CAUSE:
    //
    // A removal reported a model as deleted unless the loaded directory listed it. With sync off,
    // after sign-out, or before the first read, the directory is empty, so a card lost its reference
    // to a model that the account still keeps.
    //
    // We fixed this by treating a copy that came from the account as kept by the account.
    it('keeps card references when it removes a copy of an account model with sync off', async () => {
      records.set(modelId, record({ cloudOwnerId: 'owner-a' }))
      const store = useDisplayModelsStore()
      await store.loadDisplayModelsFromIndexedDB()
      const deleted = vi.fn()
      store.onDisplayModelsDeleted(deleted)

      await store.removeDisplayModel(modelId)

      expect(deleted).not.toHaveBeenCalled()
      expect(records.has(modelId)).toBe(false)
    })
  })
})
