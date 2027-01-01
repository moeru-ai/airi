import type { RecipeTrust } from '../../libs/recipe-signature'

import { clientKeysOf, revocationListOf } from '../../libs/recipe-signature'
import { storage } from '../storage'

const KEY = 'local:recipe-trust'

/**
 * The keys of two answers of Cloud. Cloud never takes a key, its endorsement, or its revocation off the list. So an
 * answer without one of them is older than `stored`, and what the device knows stays.
 */
function joinedKeys(stored: RecipeTrust['keys'], answered: RecipeTrust['keys']): RecipeTrust['keys'] {
  const known = stored.map((key) => {
    const now = answered.find(({ kid, pub }) => kid === key.kid && pub === key.pub)
    return now ? { ...key, ...now, endorsement: now.endorsement ?? key.endorsement, revocation: now.revocation ?? key.revocation } : key
  })
  return [...known, ...answered.filter(({ kid }) => !stored.some(key => key.kid === kid))]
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
    await navigator.locks.request('airi:recipe-trust', async () => {
      const stored = await this.read()
      const keys = stored ? joinedKeys(stored.keys, answer.keys) : answer.keys
      const { trusted } = clientKeysOf({ keys })
      const numberOf = (list: RecipeTrust['revocations']) => revocationListOf(list, trusted)?.sequence ?? 0
      const revocations = numberOf(answer.revocations) < numberOf(stored?.revocations) ? stored?.revocations : answer.revocations
      await storage.setItemRaw(KEY, { keys, revocations })
    })
  },
}
