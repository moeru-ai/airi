import type { Scope } from './contracts'
import type { Vault } from './vault'

import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export interface Denial {
  scope: Scope
  item: string
  quoteKeys: string[]
}

type Entry = Denial & { epoch: number }

const originMac = Buffer.alloc(32)

/** A separate journal outlives snapshots. Replay is mandatory before the owner serves recall. */
export class SuppressionLedger {
  #db: DatabaseSync
  #mac: Buffer = originMac
  #entries: Entry[] = []
  #items = new Set<string>()
  #quotes = new Set<string>()
  #vault: Vault

  constructor(path: string, vault: Vault) {
    this.#vault = vault
    this.#db = new DatabaseSync(path)
    try {
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS formation_fence (
          id INTEGER PRIMARY KEY CHECK(id = 1), epoch INTEGER NOT NULL, mac BLOB NOT NULL CHECK(length(mac) = 32)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS denials (
          epoch INTEGER PRIMARY KEY, payload TEXT NOT NULL, mac BLOB NOT NULL CHECK(length(mac) = 32)
        ) STRICT;
      `)
      this.#db.prepare('INSERT OR IGNORE INTO formation_fence VALUES(1, 0, ?)').run(this.#vault.fingerprint('formation-fence', 0))
      if (this.formationFence < 0)
        throw new Error('invalid-formation-fence')
      for (const row of this.#db.prepare('SELECT * FROM denials ORDER BY epoch').iterate()) {
        const { mac, payload, epoch } = row as { mac: Uint8Array, payload: string, epoch: number }
        const entry = JSON.parse(payload) as Entry
        if (epoch !== this.epoch + 1 || entry.epoch !== epoch
          || !timingSafeEqual(mac, this.#sign(payload))) {
          throw new Error('invalid-suppression-journal')
        }
        this.#apply(entry, Buffer.from(mac))
      }
    }
    catch (error) {
      this.#db.close()
      throw error
    }
  }

  get epoch(): number { return this.#entries.length }

  get entries(): readonly Entry[] { return this.#entries }

  denies(scope: Scope, item: string, quoteKey: string): boolean {
    return this.#items.has(JSON.stringify([scope.user, scope.character, item]))
      || this.#quotes.has(quoteKey)
  }

  append(denial: Denial): Entry {
    const previous = this.#entries.find(entry =>
      entry.scope.user === denial.scope.user && entry.scope.character === denial.scope.character && entry.item === denial.item)
    if (previous)
      return previous

    const entry = { ...denial, epoch: this.epoch + 1 }
    const payload = JSON.stringify(entry)
    const mac = this.#sign(payload)
    this.#db.prepare('INSERT INTO denials VALUES (?, ?, ?)').run(entry.epoch, payload, mac)
    this.#apply(entry, mac)
    return entry
  }

  get formationFence(): number {
    const row = this.#db.prepare('SELECT epoch, mac FROM formation_fence').get()!
    const epoch = Number(row.epoch)
    if (!timingSafeEqual(row.mac as Uint8Array, this.#vault.fingerprint('formation-fence', epoch)))
      throw new Error('invalid-formation-fence')
    return epoch
  }

  advanceFormationFence(): number {
    const epoch = this.formationFence + 1
    this.#db.prepare('UPDATE formation_fence SET epoch = ?, mac = ?').run(epoch, this.#vault.fingerprint('formation-fence', epoch))
    return epoch
  }

  close(): void { this.#db.close() }

  #sign(payload: string): Buffer {
    return this.#vault.fingerprint('journal-chain', [this.#mac.toString('hex'), payload])
  }

  #apply(entry: Entry, mac: Buffer): void {
    this.#entries.push(entry)
    this.#items.add(JSON.stringify([entry.scope.user, entry.scope.character, entry.item]))
    for (const key of entry.quoteKeys)
      this.#quotes.add(key)
    this.#mac = mac
  }
}
