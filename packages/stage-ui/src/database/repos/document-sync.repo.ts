import type { SyncState } from '../../libs/document-sync'

import { storage } from '../storage'

// The sync state belongs to one account and one feature. The local documents
// belong to the device, so a second account on the device starts without sync history.
const stateKey = (name: string, userId: string) => `local:document-sync/${name}/${userId}`
// The `local` store cannot list its keys (see `database/storage.ts`), so each feature keeps the accounts that have a state.
const accountsKey = (name: string) => `local:document-sync-accounts/${name}`

export const documentSyncRepo = {
  async getState(name: string, userId: string) {
    return await storage.getItemRaw<SyncState>(stateKey(name, userId))
  },

  async listSyncedAccounts(name: string): Promise<string[]> {
    return await storage.getItemRaw<string[]>(accountsKey(name)) ?? []
  },

  async saveState(name: string, userId: string, state: SyncState) {
    const accounts = await storage.getItemRaw<string[]>(accountsKey(name)) ?? []
    if (!accounts.includes(userId))
      await storage.setItemRaw(accountsKey(name), [...accounts, userId])
    await storage.setItemRaw(stateKey(name, userId), state)
  },

  /**
   * Forgets the sync state of every account for one feature. A reset of the local data calls it: without a state,
   * the next run reads the account as a new device does, so the reset does not remove the copies in the account.
   *
   * Only states saved since the account list exists are found. Memory sync started with it.
   */
  async removeStates(name: string) {
    const accounts = await storage.getItemRaw<string[]>(accountsKey(name)) ?? []
    await Promise.all(accounts.map(userId => storage.removeItem(stateKey(name, userId))))
    await storage.removeItem(accountsKey(name))
  },
}
