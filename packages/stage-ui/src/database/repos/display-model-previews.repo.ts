import type { Storage } from 'unstorage'

import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../storage'

/**
 * The preview image of a display model that the account holds, as another device uploaded it.
 * A model with a local copy uses the preview of its record instead.
 */
export interface StoredDisplayModelPreview {
  modelId: string
  /** The name of the account file. */
  name: string
  /** The account that lists the preview. Another account never reads or removes it. */
  accountOwnerId: string
  /** The image, or `undefined` until it downloads. */
  file?: Blob
}

const previewPrefix = 'display-preview-'

/** Device storage for the previews of models that only the account holds. One preview per model id. */
export function createDisplayModelPreviewsRepo(store: Storage) {
  return {
    async list() {
      return (await listRawItems<StoredDisplayModelPreview>(store, previewPrefix)).map(([, value]) => value)
    },

    async get(modelId: string) {
      return await store.getItemRaw<StoredDisplayModelPreview>(`${previewPrefix}${modelId}`) ?? undefined
    },

    async save(preview: StoredDisplayModelPreview) {
      await store.setItemRaw(`${previewPrefix}${preview.modelId}`, preview)
    },

    async remove(modelId: string) {
      await store.removeItem(`${previewPrefix}${modelId}`)
    },
  }
}

export const displayModelPreviewsRepo = createDisplayModelPreviewsRepo(prefixStorage(storage, 'device'))
