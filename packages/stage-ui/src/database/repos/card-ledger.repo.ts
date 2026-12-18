import type { CardLedger } from '../../libs/bubble-cards/card-ledger'

import { getBootProfileId, isIndexedDbAvailable, PROFILE_CHAT_SCOPE_ID, profileDatabase } from '@proj-airi/stage-shared/storage'
import { normalizeKey } from 'unstorage'

/**
 * The key of the ledger in `sync_meta`, as the `local` mount of the client storage writes it. It is the key of the index
 * of the timers before the ledger, under the one chat space of the profile, so the timers that it holds read on.
 */
const LEDGER_KEY = normalizeKey(`local:card-wakes/${PROFILE_CHAT_SCOPE_ID}`)

/** The ledger when the platform has no IndexedDB, for example in unit tests. */
let memoryLedger: CardLedger = { entries: [] }

/** Reads a stored ledger. The client storage keeps it as JSON text, and a migration of old data as an object. */
function parsed(value: unknown): CardLedger {
  const record = typeof value === 'string' ? JSON.parse(value) as Partial<CardLedger> : value as Partial<CardLedger> | undefined
  return { ...record, entries: record?.entries ?? [] }
}

/**
 * The ledger of the timers of the profile (see `card-ledger.ts`), in the database of the profile. Every change runs in
 * one transaction of the database, so a change of another context does not land between the read and the write. Each
 * call reads the database again, so a context sees what another context wrote.
 */
export class CardLedgerRepo {
  async read(): Promise<CardLedger> {
    if (!isIndexedDbAvailable())
      return structuredClone(memoryLedger)
    const row = await profileDatabase(getBootProfileId()).sync_meta.get(LEDGER_KEY)
    return parsed(row?.value)
  }

  /**
   * Runs `change` on the ledger in one transaction and saves the ledger when `change` changed it. `change` runs at once
   * and awaits nothing, as a transaction of the database needs. It returns what `change` returns.
   */
  async transact<T>(change: (ledger: CardLedger) => T): Promise<T> {
    if (!isIndexedDbAvailable()) {
      const ledger = structuredClone(memoryLedger)
      const result = change(ledger)
      memoryLedger = ledger
      return result
    }
    const database = profileDatabase(getBootProfileId())
    return database.transaction('rw', database.sync_meta, async () => {
      const row = await database.sync_meta.get(LEDGER_KEY)
      const ledger = parsed(row?.value)
      const before = JSON.stringify(ledger)
      const result = change(ledger)
      const after = JSON.stringify(ledger)
      if (after !== before)
        await database.sync_meta.put({ key: LEDGER_KEY, value: after })
      return result
    })
  }
}
