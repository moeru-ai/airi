import type { RecipeTrust } from '../../libs/recipe-signature'

import { clientKeysOf, revocationListOf } from '../../libs/recipe-signature'
import { storage } from '../storage'

const KEY = 'local:recipe-trust'

/** The keys and the list of harmful recipes that Cloud answered last, in one record. The device needs them offline. */
export const recipeTrustRepo = {
  async read(): Promise<RecipeTrust | undefined> {
    return await storage.getItemRaw<RecipeTrust>(KEY) ?? undefined
  },
  /**
   * Stores an answer of Cloud. A list with a lower number than the stored one is an old answer, so the stored list stays.
   * A stored list that only a revoked key signed counts for nothing and goes.
   */
  async write(answer: RecipeTrust) {
    await navigator.locks.request('airi:recipe-trust', async () => {
      const stored = await this.read()
      const { trusted } = clientKeysOf(answer)
      const numberOf = (trust: RecipeTrust | undefined) => revocationListOf(trust?.revocations, trusted)?.sequence ?? 0
      const revocations = numberOf(answer) < numberOf(stored) ? stored?.revocations : answer.revocations
      await storage.setItemRaw(KEY, { ...answer, revocations })
    })
  },
}
