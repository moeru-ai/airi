import { accountDataRepo } from '../../database/repos/account-data.repo'

export interface AccountDataHandlers<T extends object> {
  /** Reads the local data of the feature, in a form that IndexedDB can store. */
  capture: () => T | Promise<T>
  /**
   * Replaces the local data of the feature. `undefined` means that the account has no data on this device. The
   * feature then starts as on a new device, and forgets the sync state of the account, so the next sync run reads
   * the account and removes nothing from it.
   *
   * A switch that stops halfway calls it again, so it must replace the data, not merge into it.
   */
  restore: (data: T | undefined, userId: string) => Promise<void>
  /**
   * The accounts that synchronized this feature on this device before the owner record existed, first one first.
   * Data without an owner and with a sync history of other accounts only belongs to the last of them.
   */
  previousAccounts?: () => Promise<string[]>
}

/** What {@link claimAccountData} did with the local data. */
export type AccountDataClaim = 'kept' | 'adopted' | 'switched'

/**
 * Makes the local data of one feature belong to the account that signed in.
 *
 * The local data belongs to one account at a time. When another account signs in, the data of the earlier
 * account stays on this device, stored apart, and the data that the new account left here comes back. A sync run
 * that starts after this call can only send the data of its own account.
 *
 * Use when:
 * - A feature keeps data of one account on the device and sends it to that account, for example characters,
 *   memories, or provider connections.
 *
 * Expects:
 * - The caller claims only for a signed-in account whose session is verified.
 * - Any window can call it. A Web Lock for each feature lets one claim run at a time across windows.
 *
 * Returns:
 * - `kept` when the data belongs to the account. `adopted` when the data had no owner, for example on a new device
 *   or for data from before sign-in, and the account takes it. `switched` when the data of the account replaced it.
 */
export function claimAccountData<T extends object>(feature: string, userId: string, handlers: AccountDataHandlers<T>): Promise<AccountDataClaim> {
  // Two windows that switch at the same time would each store the local data, and the second one would store the
  // data that the first one brought back as the data of the account that left.
  return navigator.locks.request(`airi:account-data:${feature}`, () => claim(feature, userId, handlers))
}

async function claim<T extends object>(feature: string, userId: string, handlers: AccountDataHandlers<T>): Promise<AccountDataClaim> {
  const record = await accountDataRepo.getOwner(feature)
  if (record?.owner === userId && !record.switchingTo)
    return 'kept'

  let owner = record?.owner
  // NOTICE:
  // Devices from before the owner record have local data of the account that last synchronized here. Without
  // this, the next account to sign in would take that data.
  // Root cause: the sync state was kept for each account, while the local data was kept for the device.
  // Source: `database/repos/document-sync.repo.ts` keeps the list of accounts with a sync state.
  // Removal condition: two releases after the release that adds the owner record.
  if (!record) {
    const previous = await handlers.previousAccounts?.() ?? []
    owner = previous.length > 0 && !previous.includes(userId) ? previous.at(-1) : undefined
  }

  if (!owner) {
    await accountDataRepo.setOwner(feature, { owner: userId })
    return 'adopted'
  }

  // A switch that stopped halfway stored the data of `owner` already. The local data is then partly the data of
  // another account, so do not store it again.
  if (!record?.switchingTo)
    await accountDataRepo.saveArchive(feature, owner, await handlers.capture())
  await accountDataRepo.setOwner(feature, { owner, switchingTo: userId })

  await handlers.restore(await accountDataRepo.getArchive<T>(feature, userId), userId)
  await accountDataRepo.setOwner(feature, { owner: userId })
  // Remove the stored copy last. Until the owner record names the account, a restart needs it.
  await accountDataRepo.removeArchive(feature, userId)
  return 'switched'
}

/** Deletes the owner and the stored data of every account. Only deleting all data uses it. */
export async function clearAccountData() {
  await accountDataRepo.clear()
}
