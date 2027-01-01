import type { AccountFileAdapter } from '../../libs/account-sync/file-kind'
import type { BackgroundEntry } from '../background'

import { BACKGROUND_LOCAL_ID_PREFIX } from '@proj-airi/server-sdk-shared/v2'
import { isEqual } from 'es-toolkit'
import { prefixStorage } from 'unstorage'

import { listRawItems, storage } from '../../database/storage'

/** The chat backgrounds of `stores/background.ts`. They live in the device pool, so every profile reads them. */
const backgroundFiles = prefixStorage(storage, 'device')

/**
 * The chat backgrounds as the `background` kind of the account files.
 *
 * Only the shared scene backgrounds sync. A journal or selfie image belongs to one character and keeps its prompt,
 * and the account file has only a name, so these images stay on the device.
 *
 * The device pool is shared by every profile. A background that came from one account, or that one account took,
 * carries `accountOwnerId`, and no other account takes it or removes it.
 */
export const backgroundFileAdapter: AccountFileAdapter = {
  kind: 'background',

  async list(accountId) {
    return (await listRawItems<BackgroundEntry>(backgroundFiles, BACKGROUND_LOCAL_ID_PREFIX))
      .filter(([, entry]) => entry.type === 'scene' && (!entry.accountOwnerId || entry.accountOwnerId === accountId))
      .map(([id, entry]) => ({
        localId: id,
        name: entry.title,
        readBytes: async () => entry.blob instanceof Blob ? entry.blob : undefined,
      }))
  },

  async applyRemote(file, localId, accountId) {
    const market = file.market ?? undefined
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing) {
      // The account holds other bytes under this id now, for example a new version from the market. The store
      // downloads them again, because an entry without bytes waits for its download.
      const stale = !!existing.sha256 && existing.sha256 !== file.sha256
      if (existing.title !== file.name || !isEqual(existing.market, market) || stale) {
        await backgroundFiles.setItemRaw<BackgroundEntry>(localId, {
          ...existing,
          title: file.name,
          market,
          ...(stale ? { blob: undefined, sha256: undefined } : {}),
        })
      }
      return
    }
    await backgroundFiles.setItemRaw<BackgroundEntry>(localId, {
      id: localId,
      type: 'scene',
      characterId: null,
      title: file.name,
      createdAt: Date.parse(file.createdAt),
      accountOwnerId: accountId,
      market,
    })
  },

  async removeRemote(localId, accountId) {
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing?.accountOwnerId === accountId)
      await backgroundFiles.removeItem(localId)
  },

  async markUploaded(localId, accountId) {
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing && existing.accountOwnerId !== accountId)
      await backgroundFiles.setItemRaw<BackgroundEntry>(localId, { ...existing, accountOwnerId: accountId })
  },

  async storeBytes(localId, bytes, record) {
    const existing = await backgroundFiles.getItemRaw<BackgroundEntry>(localId)
    if (existing)
      await backgroundFiles.setItemRaw<BackgroundEntry>(localId, { ...existing, blob: bytes, sha256: record.sha256 })
  },
}
