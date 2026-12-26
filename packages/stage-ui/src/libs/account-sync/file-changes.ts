import type { AccountFileKind } from '@proj-airi/server-sdk-shared/v2'

/** The channel that tells each window that the account sync changed the local files of a kind. */
export const ACCOUNT_FILES_CHANNEL = 'airi:account-files'

/** The message of {@link ACCOUNT_FILES_CHANNEL}. `at` makes two messages for one kind differ. */
export interface AccountFilesChange {
  kind: AccountFileKind
  at: number
}

let sender: BroadcastChannel | undefined

/** Tells every window, this one too, that the local files of `kind` changed. Each store reads them again. */
export function notifyAccountFilesChanged(kind: AccountFileKind) {
  if (typeof BroadcastChannel === 'undefined')
    return
  sender ??= new BroadcastChannel(ACCOUNT_FILES_CHANNEL)
  sender.postMessage({ kind, at: Date.now() } satisfies AccountFilesChange)
}
