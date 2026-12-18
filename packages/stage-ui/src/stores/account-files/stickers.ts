import type { AccountFileAdapter } from '../../libs/account-sync/file-kind'
import type { StickerEntry } from '../../types/sticker'

import { array, maxLength, minLength, object, picklist, pipe, safeParse, startsWith, string } from 'valibot'

import { recordAccountFileDeletion } from '../../database/repos/account-files.repo'
import { STICKER_WRITE_LOCK, stickersRepo } from '../../database/repos/stickers.repo'
import { stickerEmotions } from '../../types/sticker'

/** The id prefix of a sticker that the user imported. A bundled sticker ships with the app and does not sync. */
export const CUSTOM_STICKER_PREFIX = 'custom-'

/** The account metadata of a sticker image: the library entry that shows it, and the emotions of that entry. */
const StickerMetadataSchema = object({
  stickerId: pipe(string(), startsWith(CUSTOM_STICKER_PREFIX), maxLength(128)),
  emotions: pipe(array(picklist(stickerEmotions)), minLength(1), maxLength(stickerEmotions.length)),
})

function isSynced(entry: StickerEntry) {
  return entry.id.startsWith(CUSTOM_STICKER_PREFIX) && !entry.deleted
}

function withStickerLock<T>(run: () => Promise<T>) {
  return navigator.locks.request(STICKER_WRITE_LOCK, run)
}

/**
 * The imported stickers as the `sticker` kind of the account files.
 *
 * One account file is one image version, under its asset id. Its metadata names the library entry and its emotions,
 * and its name is the name of the entry. A new image gets a new asset id, so the account files never change bytes.
 *
 * A replaced version leaves the account only after the account holds the new one. The feed keeps the latest change of
 * each file, so a device that missed a replacement can read the removal of the old version before the new version.
 * A removal from the account therefore drops the entry record, and a later version of it adds the entry again. Only a
 * deletion on this device keeps the `deleted` entry, and no version from the account brings it back.
 *
 * The library entries live in the profile, so they belong to the account that the profile binds. The images live in
 * the device pool under random ids, and stay after a deletion for the replies that showed them.
 *
 * Bundled stickers do not sync. Their edits stay on the device.
 */
export const stickerFileAdapter: AccountFileAdapter = {
  kind: 'sticker',

  async list() {
    return (await stickersRepo.listEntries())
      .filter(isSynced)
      .map(entry => ({
        localId: entry.assetId,
        name: entry.name,
        metadata: { stickerId: entry.id, emotions: [...entry.emotions] },
        readBytes: async () => await stickersRepo.getImage(entry.assetId) ?? undefined,
      }))
  },

  async applyRemote(file, localId) {
    const metadata = safeParse(StickerMetadataSchema, file.metadata)
    // A file whose metadata this client cannot read names no entry.
    if (!metadata.success)
      return
    const { stickerId, emotions } = metadata.output
    await withStickerLock(async () => {
      const existing = await stickersRepo.get(stickerId)
      // A sticker that the user deleted here stays deleted.
      if (existing?.deleted)
        return
      // A replaced version changes no more, so its last change is older than the version that replaced it.
      await stickersRepo.save({ id: stickerId, assetId: localId, name: file.name, emotions: [...new Set(emotions)], deleted: false })
    })
  },

  async removeRemote(localId) {
    await withStickerLock(async () => {
      for (const entry of await stickersRepo.listEntries()) {
        // A removed old image version of an entry that shows a newer one changes nothing.
        if (isSynced(entry) && entry.assetId === localId)
          await stickersRepo.remove(entry.id)
      }
    })
  },

  /** The account holds the new image, so the versions that it replaced can leave the account. */
  async markUploaded(localId) {
    await withStickerLock(async () => {
      for (const assetId of await stickersRepo.getRetired(localId))
        await recordAccountFileDeletion({ kind: 'sticker', localId: assetId })
      await stickersRepo.setRetired(localId, [])
    })
  },

  async storeBytes(localId, bytes) {
    await stickersRepo.saveImage(localId, bytes)
  },
}
