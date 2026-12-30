import type { Storage } from 'unstorage'

import type { TransferTask } from '../../libs/file-transfer/transfer-queue'
import type { DisplayModelFile } from '../../stores/display-models'

import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

type StoredDisplayModel = Omit<DisplayModelFile, 'id' | 'type' | 'name'> & { name?: string }

const modelPrefix = 'display-model-'
const externalPrefix = 'cloud-model:'
const uploadPrefix = 'transfer-task-'

/** Earlier releases did not store the id, type, or name. The key and the file name give them. */
function fromStored(id: string, value: StoredDisplayModel): DisplayModelFile {
  return { ...value, id, type: 'file', name: value.name ?? value.file.name }
}

/**
 * Device storage for imported display models and their pending uploads.
 * Bare IDs are a permanent storage format for downloaded models. Read, edit and remove them in place.
 * New downloads use cloud-model: for external IDs so they cannot overwrite unrelated device files.
 * Neither key format changes the model ID stored in cards or sent to the account.
 */
export function createDisplayModelsRepo(store: Storage) {
  /** Identify downloads by their payload, since bare keys also store unrelated device assets. */
  async function downloadAtBareKey(id: string) {
    if (!/^[\w-]{1,128}$/.test(id))
      return
    const value = await store.getItemRaw<DisplayModelFile>(id)
    return value?.id === id && value.type === 'file' && value.cloudOwnerId && value.file instanceof Blob ? value : undefined
  }

  /** Keep existing keys in place and isolate new external IDs from other device files. */
  async function modelKey(id: string) {
    return id.startsWith(modelPrefix) || await downloadAtBareKey(id) ? id : externalPrefix + id
  }

  return {
    /** Include other clients' IDs without changing the IDs referenced by cards or the cloud directory. */
    async list() {
      const keys = await store.getKeys()
      const models = await Promise.all(keys.map(async (key) => {
        if (key.startsWith(modelPrefix) || key.startsWith(externalPrefix)) {
          const value = await store.getItemRaw<StoredDisplayModel>(key)
          const id = key.startsWith(externalPrefix) ? key.slice(externalPrefix.length) : key
          return value ? fromStored(id, value) : undefined
        }
        if (!key.startsWith(uploadPrefix))
          return downloadAtBareKey(key)
      }))
      return models.filter(model => model !== undefined)
    },

    /** Resolve a wire ID to the corresponding file. */
    async get(id: string) {
      const value = await store.getItemRaw<StoredDisplayModel>(await modelKey(id))
      return value ? fromStored(id, value) : undefined
    },

    /** Preserve the wire ID in the record itself. */
    async save(model: DisplayModelFile) {
      await store.setItemRaw(await modelKey(model.id), model)
    },

    /** Remove only the file belonging to this model. */
    async remove(id: string) {
      await store.removeItem(await modelKey(id))
    },

    async listUploads() {
      const tasks = await listRawItems<TransferTask>(store, uploadPrefix)
      return tasks.map(([, task]) => task)
    },

    async saveUpload(task: TransferTask) {
      await store.setItemRaw(`${uploadPrefix}${task.id}`, task)
    },

    async removeUpload(id: string) {
      await store.removeItem(`${uploadPrefix}${id}`)
    },
  }
}

export const displayModelsRepo = createDisplayModelsRepo(prefixStorage(storage, 'device'))
