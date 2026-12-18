import type { AccountFileAdapter, AccountFileLocalEntry } from '../../libs/account-sync/file-kind'

import { displayModelPreviewsRepo } from '../../database/repos/display-model-previews.repo'
import { displayModelsRepo } from '../../database/repos/display-models.repo'

/** The preview is a card thumbnail. A generated VRM preview is 1440 by 2560, so it is scaled down before it is sent. */
const PREVIEW_MAX_HEIGHT = 640
const PREVIEW_QUALITY = 0.85

/**
 * Scales a generated preview to {@link PREVIEW_MAX_HEIGHT} and encodes it as WebP. WebP keeps the transparent
 * background. A browser that cannot encode WebP returns PNG, which the account also takes.
 */
async function encodePreview(dataUrl: string): Promise<Blob> {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob())
  try {
    const scale = Math.min(1, PREVIEW_MAX_HEIGHT / bitmap.height)
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')
    if (!context)
      throw new Error('The preview could not be drawn')
    context.drawImage(bitmap, 0, 0, width, height)
    return await canvas.convertToBlob({ type: 'image/webp', quality: PREVIEW_QUALITY })
  }
  finally {
    bitmap.close()
  }
}

/**
 * The previews of the imported display models as the `display-model-preview` kind of the account files.
 *
 * The local id of a preview is the id of its model. A device that has a model of the account sends the preview that
 * it generated. A device without the model keeps the preview of the account in its own store, so the model list shows
 * the model before it downloads.
 *
 * The models are device-wide. A preview goes only to the account that holds its model.
 */
export const displayModelPreviewFileAdapter: AccountFileAdapter = {
  kind: 'display-model-preview',

  async list(accountId) {
    const entries: AccountFileLocalEntry[] = []
    const localIds = new Set<string>()
    for (const model of await displayModelsRepo.list()) {
      if (model.cloudOwnerId !== accountId)
        continue
      localIds.add(model.id)
      const previewImage = model.previewImage
      // A model whose preview did not render has nothing to send. The entry still keeps the stored preview out.
      if (!previewImage?.startsWith('data:'))
        continue
      entries.push({ localId: model.id, name: model.name, readBytes: () => encodePreview(previewImage) })
    }
    for (const preview of await displayModelPreviewsRepo.list()) {
      if (preview.accountOwnerId !== accountId || localIds.has(preview.modelId))
        continue
      // A preview of the account is already in the directory, so the sync never reads it. A preview that this device
      // kept when it removed its local copy can still be missing from the account, and then it is sent.
      entries.push({ localId: preview.modelId, name: preview.name, readBytes: async () => preview.file })
    }
    return entries
  },

  async applyRemote(file, localId, accountId) {
    const existing = await displayModelPreviewsRepo.get(localId)
    if (existing && existing.accountOwnerId !== accountId)
      return
    await displayModelPreviewsRepo.save({ modelId: localId, name: file.name, accountOwnerId: accountId, file: existing?.file })
  },

  async removeRemote(localId, accountId) {
    const existing = await displayModelPreviewsRepo.get(localId)
    if (existing?.accountOwnerId === accountId)
      await displayModelPreviewsRepo.remove(localId)
  },

  // The model record already names the account. The preview has nothing else to mark.
  async markUploaded() {},

  // The feed wrote the entry first. Without it, the model left the account during the download.
  async storeBytes(localId, bytes) {
    const existing = await displayModelPreviewsRepo.get(localId)
    if (existing)
      await displayModelPreviewsRepo.save({ ...existing, file: bytes })
  },
}
