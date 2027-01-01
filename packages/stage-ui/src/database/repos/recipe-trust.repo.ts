import type { RecipeTrust } from '../../libs/recipe-signature'

import { isEqual } from 'es-toolkit'

import { clientKeysOf, revocationListOf } from '../../libs/recipe-signature'
import { storage } from '../storage'

const KEY = 'local:recipe-trust'

/** One lock for the recipes and the list of harmful ones, so the list stays the same while a write compares what it saves. */
export const RECIPES_LOCK = 'airi:recipes'

/**
 * The keys of two answers of Cloud. Cloud never takes a key, its endorsement, or its revocation off the list, so an answer
 * without one of them is older than `stored`. Both entries of a key stay, because nobody verified the new one yet. One
 * entry with a proof is enough for `clientKeysOf`, so a false one never hides a revocation.
 */
function joinedKeys(stored: RecipeTrust['keys'], answered: RecipeTrust['keys']): RecipeTrust['keys'] {
  return [...stored, ...answered.filter(key => !stored.some(known => isEqual(known, key)))]
}

/** The keys and the list of harmful recipes that Cloud answered last, in one record. The device needs them offline. */
export const recipeTrustRepo = {
  async read(): Promise<RecipeTrust | undefined> {
    return await storage.getItemRaw<RecipeTrust>(KEY) ?? undefined
  },
  /**
   * Stores an answer of Cloud. Each window asks on its own, so an older answer can come last. The list with the higher
   * number stays, and the joined keys read both lists. A list that only a revoked key signed counts for nothing and goes.
   */
  async write(answer: RecipeTrust) {
    await navigator.locks.request(RECIPES_LOCK, async () => {
      const stored = await this.read()
      const keys = stored ? joinedKeys(stored.keys, answer.keys) : answer.keys
      const { trusted } = clientKeysOf(keys)
      const numberOf = (list: RecipeTrust['revocations']) => revocationListOf(list, trusted)?.sequence ?? 0
      const revocations = numberOf(answer.revocations) < numberOf(stored?.revocations) ? stored?.revocations : answer.revocations
      await storage.setItemRaw(KEY, { keys, revocations })
    })
  },
}
