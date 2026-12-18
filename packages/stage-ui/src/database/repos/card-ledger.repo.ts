import type { CardLedger } from '../../libs/bubble-cards/card-ledger'

import { getBootProfileId, isIndexedDbAvailable, profileDatabase } from '@proj-airi/stage-shared/storage'
import { normalizeKey } from 'unstorage'

/**
 * The key of the ledger of a chat space in `sync_meta`, as the `local` mount of the client storage writes it. It keeps
 * the key of the index of the timers before the ledger, so the timers that it holds read on.
 */
function keyOf(userId: string) {
  return normalizeKey(`local:card-wakes/${userId}`)
}

/** The ledgers when the platform has no IndexedDB, for example in unit tests. */
const memoryLedgers = new Map<string, CardLedger>()

/** Reads a stored ledger. The client storage keeps it as JSON text, and a migration of old data as an object. */
function parsed(value: unknown): CardLedger {
  const record = typeof value === 'string' ? JSON.parse(value) as Partial<CardLedger> : value as Partial<CardLedger> | undefined
  return { ...record, entries: record?.entries ?? [] }
}

/**
 * The ledger of the timers of one chat space (see `card-ledger.ts`), in the database of the profile. Every change runs
 * in one transaction of the database, so a change of another context does not land between the read and the write.
 * Each call reads the database again, so a context sees what another context wrote.
 */
export class CardLedgerRepo {
  constructor(private readonly userId: string) {}

  async read(): Promise<CardLedger> {
    if (!isIndexedDbAvailable())
      return structuredClone(memoryLedgers.get(this.userId) ?? { entries: [] })
    const row = await profileDatabase(getBootProfileId()).sync_meta.get(keyOf(this.userId))
    return parsed(row?.value)
  }

  /**
   * Runs `change` on the ledger in one transaction and saves the ledger when `change` changed it. `change` runs at once
   * and awaits nothing, as a transaction of the database needs. It returns what `change` returns.
   */
  async transact<T>(change: (ledger: CardLedger) => T): Promise<T> {
    if (!isIndexedDbAvailable()) {
      const ledger = structuredClone(memoryLedgers.get(this.userId) ?? { entries: [] })
      const result = change(ledger)
      memoryLedgers.set(this.userId, ledger)
      return result
    }
    const database = profileDatabase(getBootProfileId())
    const key = keyOf(this.userId)
    return database.transaction('rw', database.sync_meta, async () => {
      const row = await database.sync_meta.get(key)
      const ledger = parsed(row?.value)
      const before = JSON.stringify(ledger)
      const result = change(ledger)
      const after = JSON.stringify(ledger)
      if (after !== before)
        await database.sync_meta.put({ key, value: after })
      return result
    })
  }
}
