import { prefixStorage } from 'unstorage'

import { storage } from '../storage'

/**
 * The account that owns the local data of one feature.
 *
 * `switchingTo` is set while the data of another account replaces the local data. The data of `owner` is stored by
 * then, so a switch that stops halfway can start again without reading the local data.
 */
export interface AccountDataOwner {
  owner: string
  switchingTo?: string
}

const records = prefixStorage(storage, 'account-data')

const ownerKey = (feature: string) => `owner/${feature}`
const archiveKey = (feature: string, userId: string) => `archive/${feature}/${userId}`

/** The owner and the stored data of each account, for each feature that keeps data of one account. */
export const accountDataRepo = {
  async getOwner(feature: string) {
    return await records.getItemRaw<AccountDataOwner>(ownerKey(feature)) ?? undefined
  },

  async setOwner(feature: string, owner: AccountDataOwner) {
    await records.setItemRaw(ownerKey(feature), owner)
  },

  /** The local data that an account left on this device when another account signed in. */
  async getArchive<T>(feature: string, userId: string) {
    return await records.getItemRaw<T>(archiveKey(feature, userId)) ?? undefined
  },

  async saveArchive(feature: string, userId: string, data: object) {
    await records.setItemRaw(archiveKey(feature, userId), data)
  },

  async removeArchive(feature: string, userId: string) {
    await records.removeItem(archiveKey(feature, userId))
  },

  /** Deletes every owner and every stored account. Only deleting all data uses it. */
  async clear() {
    await records.clear()
  },
}
