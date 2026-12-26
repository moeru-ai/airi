import type { AccountFileAdapter } from '../../libs/account-sync/file-kind'

import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../../database/storage'

/**
 * A stored image of the stage backdrop gallery. The `background` store of `@proj-airi/stage-layouts` owns the record.
 * That package depends on this one, so the sync reads the record here, by its stored shape.
 */
export interface StoredBackdrop {
  id: string
  label: string
  kind: string
  importedAt?: number
  blur?: boolean
  removable?: boolean
  /** A data URL of an earlier release. The gallery moves it into `file` on load. */
  src?: string
  file?: Blob
  /** The account that the image came from, or that took it. Another account never takes or removes it. */
  accountOwnerId?: string
}

const backdropFiles = prefixStorage(storage, 'device')
export const BACKDROP_ID_PREFIX = 'background-'
/** The `kind` of an image in the gallery. The other kinds are presets that the app draws. */
const IMAGE_KIND = 'image'

/**
 * The stage backdrop gallery as the `backdrop` kind of the account files.
 *
 * The device pool is shared by every profile. An image from one account carries `accountOwnerId`, so another account
 * never takes it or removes it.
 */
export const backdropFileAdapter: AccountFileAdapter = {
  kind: 'backdrop',

  async list(accountId) {
    return (await listRawItems<StoredBackdrop>(backdropFiles, BACKDROP_ID_PREFIX))
      .filter(([, item]) => item.kind === IMAGE_KIND && (!item.accountOwnerId || item.accountOwnerId === accountId))
      .map(([id, item]) => ({
        localId: id,
        name: item.label,
        readBytes: async () => item.file instanceof Blob ? item.file : undefined,
      }))
  },

  async applyRemote(file, localId, accountId) {
    const existing = await backdropFiles.getItemRaw<StoredBackdrop>(localId)
    if (existing) {
      if (existing.label !== file.name)
        await backdropFiles.setItemRaw<StoredBackdrop>(localId, { ...existing, label: file.name })
      return
    }
    await backdropFiles.setItemRaw<StoredBackdrop>(localId, {
      id: localId,
      label: file.name,
      kind: IMAGE_KIND,
      importedAt: Date.parse(file.createdAt),
      removable: true,
      accountOwnerId: accountId,
    })
  },

  async removeRemote(localId, accountId) {
    const existing = await backdropFiles.getItemRaw<StoredBackdrop>(localId)
    if (existing?.accountOwnerId === accountId)
      await backdropFiles.removeItem(localId)
  },

  async markUploaded(localId, accountId) {
    const existing = await backdropFiles.getItemRaw<StoredBackdrop>(localId)
    if (existing && existing.accountOwnerId !== accountId)
      await backdropFiles.setItemRaw<StoredBackdrop>(localId, { ...existing, accountOwnerId: accountId })
  },

  async storeBytes(localId, bytes) {
    const existing = await backdropFiles.getItemRaw<StoredBackdrop>(localId)
    if (existing)
      await backdropFiles.setItemRaw<StoredBackdrop>(localId, { ...existing, file: bytes })
  },
}
