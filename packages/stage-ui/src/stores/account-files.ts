import type { AccountFileKind } from '@proj-airi/server-sdk-shared/v2'

import type { SyncKind } from '../libs/account-sync/engine'
import type { AccountFilesChange } from '../libs/account-sync/file-changes'

import { errorMessageFrom } from '@moeru/std'
import { mmdMotionFiles, provideMMDMotionFileSync, useMMD } from '@proj-airi/stage-ui-mmd/stores/mmd'
import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, watch } from 'vue'

import { accountFilesRepo, recordAccountFileDeletion } from '../database/repos/account-files.repo'
import { ACCOUNT_FILES_CHANNEL, notifyAccountFilesChanged } from '../libs/account-sync/file-changes'
import { createAccountFileClient } from '../libs/account-sync/file-client'
import { createAccountFileDownloader, createAccountFileSyncKind } from '../libs/account-sync/file-kind'
import { authedFetch } from '../libs/auth-fetch'
import { ACCOUNT_SYNC_FLAG } from '../libs/feature-flags'
import { SERVER_URL } from '../libs/server'
import { backdropFileAdapter } from './account-files/backdrops'
import { backgroundFileAdapter } from './account-files/backgrounds'
import { displayModelPreviewFileAdapter } from './account-files/display-model-previews'
import { mmdMotionFileAdapter } from './account-files/mmd-motions'
import { useAuthStore } from './auth'
import { useFeatureFlagsStore } from './feature-flags'
import { useProfilesStore } from './profiles'
import { useSyncPreferencesStore } from './sync-preferences'

export { ACCOUNT_FILES_CHANNEL } from '../libs/account-sync/file-changes'
export type { AccountFilesChange } from '../libs/account-sync/file-changes'

/**
 * The local stores of the account files on this client.
 *
 * Stickers and journal or selfie backgrounds are not here. Each one needs data that the account file cannot hold: the
 * emotions of a sticker, and the character and prompt of a journal image.
 */
const adapters = [backgroundFileAdapter, backdropFileAdapter, mmdMotionFileAdapter, displayModelPreviewFileAdapter]

const client = createAccountFileClient({ serverUrl: SERVER_URL, fetch: authedFetch })

/**
 * The account files as a kind of the account sync. The engine of `stores/account-sync.ts` runs it.
 * `isEnabled` is the `characters` switch, which covers everything that a character shows.
 */
export function createAccountFilesSyncKind(options: { isEnabled: () => boolean }): SyncKind {
  return createAccountFileSyncKind({
    client,
    store: accountFilesRepo,
    adapters,
    isEnabled: options.isEnabled,
    onChanged: notifyAccountFilesChanged,
  })
}

/**
 * The account files in one window: downloads of the files that another device added, and the deletions of this device.
 *
 * Use when:
 * - A store shows a file that has only its directory entry on this device, or deletes a file that can sync.
 */
export const useAccountFilesStore = defineStore('account-files', () => {
  const auth = useAuthStore()
  const featureFlags = useFeatureFlagsStore()
  const profiles = useProfilesStore()
  const syncPreferences = useSyncPreferencesStore()
  const downloader = createAccountFileDownloader({ client, store: accountFilesRepo, adapters, onChanged: notifyAccountFilesChanged })

  /** The account that the files download from. The same conditions as the account sync. */
  const ownerId = computed(() => featureFlags.isEnabled(ACCOUNT_SYNC_FLAG.key)
    && auth.isAuthenticated
    && auth.isSessionVerified
    && syncPreferences.isEnabled('characters')
    && profiles.canSyncAccount(auth.userId)
    ? auth.userId
    : undefined)

  /**
   * Downloads the bytes of a file that another device added, and stores them in the store of its kind.
   * Resolves to `undefined` without an account, for a file that the account does not list, and after a failure.
   */
  async function fetchBytes(kind: AccountFileKind, localId: string): Promise<Blob | undefined> {
    const accountId = ownerId.value
    if (!accountId)
      return undefined
    const sessionVersion = auth.sessionVersion
    const isCurrent = () => ownerId.value === accountId && auth.sessionVersion === sessionVersion
    try {
      return await downloader.fetchBytes(accountId, kind, localId, isCurrent)
    }
    catch (error) {
      console.warn(`[account-files] The ${kind} file did not download:`, errorMessageFrom(error))
      return undefined
    }
  }

  /** Records that the user deleted a local file, so the account deletes it too. Call it with the local deletion. */
  async function recordDeletion(kind: AccountFileKind, localId: string) {
    await recordAccountFileDeletion({ kind, localId })
  }

  provideMMDMotionFileSync({
    async fetchMissing(id) {
      if (!await fetchBytes('mmd-motion', id))
        return undefined
      return (await mmdMotionFiles.get(id))?.file
    },
    recordRemoval: id => recordDeletion('mmd-motion', id),
  })
  onScopeDispose(() => provideMMDMotionFileSync(undefined))

  // The stage loads a motion again when its file arrives, for example after its list arrived with the settings.
  const { data: filesChange } = useBroadcastChannel<AccountFilesChange, AccountFilesChange>({ name: ACCOUNT_FILES_CHANNEL })
  watch(filesChange, (change) => {
    if (change?.kind === 'mmd-motion')
      useMMD().motionFilesChanged()
  })

  return {
    fetchBytes,
    recordDeletion,
  }
})
