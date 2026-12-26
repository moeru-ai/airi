import type { AccountFileDeletion, AccountFileDirectory, AccountFileStore } from '../../libs/account-sync/file-kind'

import { prefixStorage } from 'unstorage'

import { storage } from '../storage'

// The directory belongs to the account that the profile binds, so it lives in the profile with the cursor.
const records = prefixStorage(storage, 'account-sync')
const directoryKey = (accountId: string) => `files:${accountId}`
const deletionsKey = 'file-deletions'

const emptyDirectory = (): AccountFileDirectory => ({ files: {}, uploads: {} })

function deletionKey(deletion: AccountFileDeletion) {
  return `${deletion.kind}\n${deletion.localId}`
}

/** One lock for the records of the account files, across windows, so two writes never replace each other. */
function locked<T>(run: () => Promise<T>) {
  return navigator.locks.request('airi:account-sync:files', run)
}

async function readDeletions() {
  return await records.getItemRaw<Record<string, AccountFileDeletion>>(deletionsKey) ?? {}
}

/** The file directory of each account on this profile, and the files that the user deleted here. */
export const accountFilesRepo: AccountFileStore = {
  async getDirectory(accountId) {
    return await records.getItemRaw<AccountFileDirectory>(directoryKey(accountId)) ?? emptyDirectory()
  },

  async updateDirectory(accountId, change) {
    await locked(async () => {
      const current = await records.getItemRaw<AccountFileDirectory>(directoryKey(accountId)) ?? emptyDirectory()
      await records.setItemRaw(directoryKey(accountId), change(current))
    })
  },

  async clearDirectory(accountId) {
    await locked(() => records.removeItem(directoryKey(accountId)))
  },

  async listDeletions() {
    return Object.values(await readDeletions())
  },

  async removeDeletion(deletion) {
    await locked(async () => {
      const { [deletionKey(deletion)]: _removed, ...rest } = await readDeletions()
      await records.setItemRaw(deletionsKey, rest)
    })
  },
}

/**
 * Records that the user deleted a local file. The next sync deletes the file of the account. Call it from the store that
 * owns the file, in the same step as the deletion. A deletion is never inferred from a missing file.
 */
export async function recordAccountFileDeletion(deletion: AccountFileDeletion) {
  await locked(async () => {
    const current = await readDeletions()
    await records.setItemRaw(deletionsKey, { ...current, [deletionKey(deletion)]: { kind: deletion.kind, localId: deletion.localId } })
  })
}
