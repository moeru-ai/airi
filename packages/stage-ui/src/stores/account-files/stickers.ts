import type { AccountFileAdapter } from '../../libs/account-sync/file-kind'
import type { StickerEntry } from '../../types/sticker'

import { array, maxLength, minLength, object, picklist, pipe, safeParse, startsWith, string } from 'valibot'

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
      // The feed gives the changes of the account in order, so the latest image version of the entry arrives last.
      await stickersRepo.save({ id: stickerId, assetId: localId, name: file.name, emotions: [...new Set(emotions)], deleted: false })
    })
  },

  async removeRemote(localId) {
    await withStickerLock(async () => {
      for (const entry of await stickersRepo.listEntries()) {
        // A removed old image version of an entry that shows a newer one changes nothing.
        if (isSynced(entry) && entry.assetId === localId)
          await stickersRepo.save({ ...entry, deleted: true })
      }
    })
  },

  // The entries are in the profile, so no other account reads them.
  async markUploaded() {},

  async storeBytes(localId, bytes) {
    await stickersRepo.saveImage(localId, bytes)
  },
}
