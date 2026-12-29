import type { SyncState } from '../document-sync'

import { readDeletedCharacterIds } from '@proj-airi/stage-shared/storage'

import { documentMirrorRepo } from '../../database/repos/account-sync.repo'
import { documentSyncRepo } from '../../database/repos/document-sync.repo'
import { CHARACTER_CARDS_FEED, createMirroredDocumentClient } from '../account-sync/document-feed'
import { authedFetch } from '../auth-fetch'
import { createDocumentSyncClient } from '../document-sync'
import { SERVER_URL } from '../server'

const collection = 'character-cards'

/** Only normal sync reads the mirror. Permanent deletion requires a fresh answer from the server. */
export function createCardAccountClient() {
  const route = { serverUrl: SERVER_URL, path: `/api/v1/${collection}` }
  const direct = createDocumentSyncClient({ ...route, fetch: authedFetch })
  const live = createDocumentSyncClient({
    ...route,
    fetch: (input, init) => authedFetch(input, { ...init, cache: 'no-store' }),
  })

  return {
    history: direct.history,
    snapshot: direct.snapshot,

    async isAbsent(id: string) {
      const { documents } = await live.list()
      return !documents.some(document => document.id === id && !document.deletedAt)
    },

    async openSync(accountId: string, useMirror: boolean, isCurrent: () => boolean) {
      const state: SyncState = await documentSyncRepo.getState(collection, accountId) ?? { documents: {} }
      if (!isCurrent())
        return
      return {
        client: useMirror
          ? createMirroredDocumentClient({ base: direct, feed: CHARACTER_CARDS_FEED, accountId, store: documentMirrorRepo, isCurrent })
          : direct,
        state,
        isCurrent,
        readDeleted: readDeletedCharacterIds,
        saveState: (next: SyncState) => documentSyncRepo.saveState(collection, accountId, next),
      }
    },
  }
}
