import type { AccountVoice } from '../libs/account-voices'

import { voiceDocumentFields } from '@proj-airi/server-sdk-shared/v2'
import { defineStore } from 'pinia'
import { shallowRef } from 'vue'

import { documentMirrorRepo } from '../database/repos/account-sync.repo'
import { createMirroredDocumentClient, VOICES_FEED } from '../libs/account-sync'
import { voicesOfDocuments } from '../libs/account-voices'
import { authedFetch } from '../libs/auth-fetch'
import { createDocumentSyncClient } from '../libs/document-sync'
import { SERVER_URL } from '../libs/server'

/**
 * The voices that the user got from the market, as the account holds them.
 *
 * The account is the only copy. The change feed fills the voice mirror, and this store reads it, so the voices stay
 * readable offline. A rename or a deletion goes to the voice routes, and their answer updates the mirror. A character
 * that uses a voice copies it into `modules.speech` of its card, as with an official voice.
 * See `server/docs/ai/adr/2027-01-01-market-resources-in-the-library.md`.
 *
 * Use when:
 * - A voice picker lists the voices of the account.
 *
 * Expects:
 * - The account sync calls `load` with its account after each change of the feed and each change of the account.
 */
export const useAccountVoicesStore = defineStore('account-voices', () => {
  const voices = shallowRef<AccountVoice[]>([])
  let accountId: string | undefined

  /** Reads the voices of `userId` from the mirror. Without an account, the list is empty. */
  async function load(userId: string | undefined) {
    accountId = userId
    if (!userId) {
      voices.value = []
      return
    }
    const record = await documentMirrorRepo.get(VOICES_FEED, userId)
    // Another account signed in while the mirror was read.
    if (accountId === userId)
      voices.value = voicesOfDocuments(Object.values(record.documents))
  }

  function clientOf(userId: string) {
    return createMirroredDocumentClient({
      base: createDocumentSyncClient({ serverUrl: SERVER_URL, path: '/api/v1/voices', fetch: authedFetch }),
      feed: VOICES_FEED,
      accountId: userId,
      store: documentMirrorRepo,
      isCurrent: () => accountId === userId,
    })
  }

  /** Reads the mirror again after a write, unless another account signed in meanwhile. */
  async function reloadIf(userId: string) {
    if (accountId === userId)
      await load(userId)
  }

  function requireAccount() {
    if (!accountId)
      throw new Error('Voices need a signed-in account')
    return accountId
  }

  /** Gives a voice another name. A newer version of the voice keeps it. */
  async function rename(id: string, name: string) {
    const userId = requireAccount()
    const voice = voices.value.find(candidate => candidate.id === id)
    if (!voice)
      return
    const document = (await documentMirrorRepo.get(VOICES_FEED, userId)).documents[id]
    const field = document?.fields.find(candidate => candidate.key === voiceDocumentFields.name)
    if (accountId !== userId)
      return
    await clientOf(userId).push(id, [{ key: voiceDocumentFields.name, baseRevision: field?.revision ?? 0, value: name }])
    await reloadIf(userId)
  }

  /** Removes a voice from the account. Getting it on the market again adds it back. */
  async function remove(id: string) {
    const userId = requireAccount()
    const voice = voices.value.find(candidate => candidate.id === id)
    if (!voice)
      return
    await clientOf(userId).remove(id, voice.revision)
    await reloadIf(userId)
  }

  return { voices, load, rename, remove }
})
