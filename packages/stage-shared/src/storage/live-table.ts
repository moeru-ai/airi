import type { IntervalTree, ObservabilitySet, Table } from 'dexie'

import Dexie, { RangeSet } from 'dexie'

/** One record of a {@link LiveTable} that changed. `row` is `undefined` when the record is gone. */
export interface LiveTableChange<Row> {
  key: string
  row: Row | undefined
}

export interface LiveTableOptions<Row extends { updatedAt: number }> {
  keyOf: (row: Row) => string
  /**
   * Orders two versions of one record that have the same `updatedAt`. A positive result means that `a` wins.
   * Every window must reach the same answer from the same two versions, so it can read only the versions.
   */
  compareTie: (a: Row, b: Row) => number
  /**
   * Runs after the cached copy changed: by a local write, or by a version that another writer stored.
   * A version with the same `updatedAt` and the same content replaces the cached one without a change.
   */
  onChange: (changes: LiveTableChange<Row>[]) => void
}

type PendingOperation<Row> = { kind: 'put', row: Row } | { kind: 'delete' }

/** The tables of this window that hold writes. The page lifecycle listeners write them out before the page goes. */
const attachedTables = new Set<{ persistBeforeUnload: () => void }>()
let lifecycleListenersInstalled = false

function persistAttachedTablesBeforeUnload(): void {
  for (const table of attachedTables)
    table.persistBeforeUnload()
}

function installLifecycleListeners(): void {
  if (lifecycleListenersInstalled || typeof globalThis.addEventListener !== 'function')
    return
  lifecycleListenersInstalled = true
  // `visibilitychange` is the last event that mobile browsers send before they can stop a page in the background.
  // `pagehide` covers a close or a reload on desktop.
  globalThis.addEventListener('pagehide', persistAttachedTablesBeforeUnload)
  globalThis.document?.addEventListener('visibilitychange', () => {
    if (globalThis.document.visibilityState === 'hidden')
      persistAttachedTablesBeforeUnload()
  })
}

/**
 * The primary keys that one mutation changed, or `'all'` when it changed a range, for example a `clear()`.
 * Dexie reports each mutation as an interval tree of keys. A single key is an interval whose bounds are equal.
 */
function mutatedKeys(tree: IntervalTree): string[] | 'all' {
  const keys: string[] = []
  for (const node of RangeSet(tree)) {
    if (typeof node.from !== 'string' || node.from !== node.to)
      return 'all'
    keys.push(node.from)
  }
  return keys
}

/**
 * Orders two values by their JSON text. Two windows that hold the same two values get the same order.
 *
 * @example
 * compareSerialized('ja', 'en')
 * // => 1
 */
export function compareSerialized(a: unknown, b: unknown): number {
  const serialize = (value: unknown) => {
    try {
      return JSON.stringify(value) ?? ''
    }
    catch {
      return String(value)
    }
  }
  const left = serialize(a)
  const right = serialize(b)
  if (left === right)
    return 0
  return left > right ? 1 : -1
}

/**
 * A synchronous copy of one IndexedDB table that stays equal to the database and to the copies of other windows.
 *
 * State model:
 * - `rows` is the copy that callers read synchronously. Local writes change it at once.
 * - `pending` holds local writes until the end of the current task. `inflight` holds the writes that a transaction
 *   carries and that have not committed yet.
 * - Every change that any window commits reaches each copy through `Dexie.on('storagemutated')`. The copy then reads
 *   the changed keys again. The reads run one after the other, so a later read never applies older rows.
 *
 * Conflict rule: the version with the larger `updatedAt` wins, and `compareTie` decides a tie. The write transaction
 * reads the stored version and keeps it when it is newer, so the database never goes back to an older version. A
 * window that loses a write takes the stored version. A record that is gone from the database is gone from the copy,
 * unless this window still writes it.
 *
 * Lifecycle: `hydrate` starts the listener and reads the whole table. `detach` stops it. A write that is in flight
 * during `detach` still commits, but its result no longer changes the copy.
 */
export class LiveTable<Row extends { updatedAt: number }> {
  private table: Table<Row, string> | null = null
  /** Increases on each attach and detach. A read or a write result from an earlier generation is dropped. */
  private generation = 0
  private readonly rows = new Map<string, Row>()
  private readonly pending = new Map<string, PendingOperation<Row>>()
  private readonly inflight = new Map<string, PendingOperation<Row>>()
  private readonly writes = new Set<Promise<void>>()
  private persistScheduled = false
  private readChain: Promise<void> = Promise.resolve()
  private queuedRead: { keys: Set<string>, all: boolean, done: Promise<void> } | null = null
  /** The largest `updatedAt` that this copy has seen. A local write is always newer than every version it saw. */
  private lastStamp = 0
  private readonly onStorageMutated = (parts: ObservabilitySet) => this.handleMutation(parts)
  private readonly lifecycleEntry = { persistBeforeUnload: () => this.persistBeforeUnload() }

  constructor(private readonly options: LiveTableOptions<Row>) {}

  /**
   * Binds the copy to `table` and reads it. A `null` table keeps the copy in memory only, for example in Node tests.
   * The listener starts before the read, so a change that commits during the read is read again after it.
   */
  async hydrate(table: Table<Row, string> | null): Promise<void> {
    this.detach()
    if (!table)
      return
    this.table = table
    Dexie.on.storagemutated.subscribe(this.onStorageMutated)
    attachedTables.add(this.lifecycleEntry)
    installLifecycleListeners()
    try {
      await this.requestRead('all')
    }
    catch (error) {
      // An empty copy would look like default settings, and an edit on it would replace the stored values.
      // The failure goes to the boot, which can retry.
      this.detach()
      throw error
    }
  }

  /**
   * Unbinds the copy and empties it. With `notify`, each removed record reaches `onChange`.
   * Queued writes that no transaction carries yet are dropped. Call `flush` first to keep them.
   */
  detach(options?: { notify?: boolean }): void {
    if (this.table) {
      Dexie.on.storagemutated.unsubscribe(this.onStorageMutated)
      attachedTables.delete(this.lifecycleEntry)
    }
    this.table = null
    this.generation += 1
    this.pending.clear()
    this.inflight.clear()
    this.queuedRead = null
    const removed = [...this.rows.keys()].map(key => ({ key, row: undefined }))
    this.rows.clear()
    if (options?.notify && removed.length > 0)
      this.options.onChange(removed)
  }

  get(key: string): Row | undefined {
    return this.rows.get(key)
  }

  values(): IterableIterator<Row> {
    return this.rows.values()
  }

  keys(): IterableIterator<string> {
    return this.rows.keys()
  }

  /** Returns a write time that is later than now and later than every version that this copy saw. */
  stamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1)
    return this.lastStamp
  }

  /** The order of two versions of one record. A positive result means that `a` is newer. */
  compare(a: Row, b: Row): number {
    return (a.updatedAt - b.updatedAt) || this.options.compareTie(a, b)
  }

  /**
   * Writes local versions and removes records. The copy changes at once, and the database follows at the end of the
   * task. A version that is older than the cached one is ignored.
   */
  commit(changes: { put?: readonly Row[], remove?: readonly string[] }): void {
    const applied: LiveTableChange<Row>[] = []
    for (const row of changes.put ?? []) {
      const key = this.options.keyOf(row)
      const current = this.rows.get(key)
      if (current && this.compare(row, current) < 0)
        continue
      this.observe(row.updatedAt)
      this.rows.set(key, row)
      this.queue(key, { kind: 'put', row })
      applied.push({ key, row })
    }
    for (const key of changes.remove ?? []) {
      const existed = this.rows.delete(key)
      this.queue(key, { kind: 'delete' })
      if (existed)
        applied.push({ key, row: undefined })
    }
    if (applied.length > 0)
      this.options.onChange(applied)
  }

  /** Removes every record from the copy and the table. */
  async clear(): Promise<void> {
    const removed = [...this.rows.keys()].map(key => ({ key, row: undefined }))
    this.rows.clear()
    this.pending.clear()
    if (removed.length > 0)
      this.options.onChange(removed)
    const table = this.table
    if (!table)
      return
    // Transactions run in the order that they start, so the writes that are in flight commit before this clear.
    await this.track(table.clear())
  }

  /** Writes every queued change and waits until each write transaction of this copy has ended. */
  async flush(): Promise<void> {
    this.persistPending()
    while (this.writes.size > 0) {
      await Promise.allSettled(this.writes)
      this.persistPending()
    }
  }

  /** Waits until the writes have ended and the copy has read every change that it was told about. */
  async settled(): Promise<void> {
    await this.flush()
    let chain: Promise<void>
    do {
      chain = this.readChain
      await chain
      await this.flush()
    } while (chain !== this.readChain)
  }

  /**
   * Writes the queued and the uncommitted local versions in one transaction that the page starts synchronously.
   *
   * NOTICE:
   * A normal write reads the stored version first and writes in the read callback. A page that closes runs no more
   * callbacks, so such a write can end without its put. This write skips the read: it places every put before the
   * handler returns, and `commit()` asks the browser to commit at once.
   * Cost: in the moment before a close, it can replace a newer version that another window wrote of the same key.
   * That window keeps its version on screen and stores it again on its next write of the key.
   * It goes through the native handle because a Dexie call places its requests in later microtasks.
   * Source/context: IndexedDB has no synchronous commit, and `pagehide` is the last event a closing page gets.
   * Removal condition: a browser API that keeps a page alive until its IndexedDB writes commit.
   */
  persistBeforeUnload(): void {
    const table = this.table
    if (!table || !table.db.isOpen())
      return
    const operations = new Map([...this.inflight, ...this.pending])
    if (operations.size === 0)
      return
    try {
      const transaction = table.db.backendDB().transaction(table.name, 'readwrite')
      const store = transaction.objectStore(table.name)
      for (const [key, operation] of operations) {
        if (operation.kind === 'put')
          store.put(operation.row)
        else
          store.delete(key)
      }
      transaction.commit()
    }
    catch (error) {
      console.warn('[client-storage] Failed to write the last changes before the page closed:', error)
    }
  }

  private observe(updatedAt: number): void {
    if (updatedAt > this.lastStamp)
      this.lastStamp = updatedAt
  }

  private hasLocalWrite(key: string): boolean {
    return this.pending.has(key) || this.inflight.has(key)
  }

  private queue(key: string, operation: PendingOperation<Row>): void {
    if (!this.table)
      return
    this.pending.set(key, operation)
    if (this.persistScheduled)
      return
    this.persistScheduled = true
    queueMicrotask(() => {
      this.persistScheduled = false
      this.persistPending()
    })
  }

  private track(write: Promise<unknown>): Promise<void> {
    const tracked = write
      .then(() => {})
      .catch((error) => {
        console.warn('[client-storage] IndexedDB write failed:', error)
      })
      .finally(() => {
        this.writes.delete(tracked)
      })
    this.writes.add(tracked)
    return tracked
  }

  private persistPending(): void {
    const table = this.table
    if (!table || this.pending.size === 0)
      return
    const batch = new Map(this.pending)
    this.pending.clear()
    for (const [key, operation] of batch)
      this.inflight.set(key, operation)

    const generation = this.generation
    const write = this.writeBatch(table, batch)
      .then((newerStored) => {
        if (generation === this.generation && newerStored.length > 0)
          this.merge(newerStored, [])
      })
      .finally(() => {
        for (const [key, operation] of batch) {
          if (this.inflight.get(key) === operation)
            this.inflight.delete(key)
        }
      })
    void this.track(write)
  }

  /**
   * Stores each put unless the stored version is newer. Returns the stored versions that won, so the copy takes them.
   * The read and the writes share one transaction, so no other window can write between them.
   */
  private async writeBatch(table: Table<Row, string>, batch: Map<string, PendingOperation<Row>>): Promise<Row[]> {
    const puts: Row[] = []
    const deletes: string[] = []
    for (const [key, operation] of batch) {
      if (operation.kind === 'put')
        puts.push(operation.row)
      else
        deletes.push(key)
    }

    return await table.db.transaction('rw', table, async () => {
      const stored = await table.bulkGet(puts.map(row => this.options.keyOf(row)))
      const winners: Row[] = []
      const newerStored: Row[] = []
      puts.forEach((row, index) => {
        const current = stored[index]
        if (!current || this.compare(row, current) >= 0)
          winners.push(row)
        else
          newerStored.push(current)
      })
      if (winners.length > 0)
        await table.bulkPut(winners)
      if (deletes.length > 0)
        await table.bulkDelete(deletes)
      return newerStored
    })
  }

  private handleMutation(parts: ObservabilitySet): void {
    const table = this.table
    if (!table)
      return
    // A part names the database, the table, and the index. The empty index name lists the changed primary keys.
    const tree = parts[`idb://${table.db.name}/${table.name}/`]
    // The mutation changed other tables or other databases.
    if (!tree)
      return
    this.requestRead(mutatedKeys(tree)).catch((error) => {
      console.warn('[client-storage] IndexedDB read failed:', error)
    })
  }

  /**
   * Queues a read of `keys`. Requests that arrive before the queued read starts join it. The chain runs one read at a
   * time, and each read starts after the mutation that asked for it, so it never returns rows older than that mutation.
   */
  private requestRead(keys: string[] | 'all'): Promise<void> {
    if (!this.queuedRead) {
      const request = { keys: new Set<string>(), all: false, done: Promise.resolve() }
      const generation = this.generation
      this.queuedRead = request
      request.done = this.readChain.then(async () => {
        if (this.queuedRead === request)
          this.queuedRead = null
        await this.read(request, generation)
      })
      // A failed read must not stop the reads after it. The caller of this read still gets the failure.
      this.readChain = request.done.catch(() => {})
    }
    if (keys === 'all')
      this.queuedRead.all = true
    else
      keys.forEach(key => this.queuedRead!.keys.add(key))
    return this.queuedRead.done
  }

  private async read(request: { keys: Set<string>, all: boolean }, generation: number): Promise<void> {
    const table = this.table
    if (!table || generation !== this.generation)
      return

    if (request.all) {
      const rows = await table.toArray()
      if (generation !== this.generation)
        return
      const storedKeys = new Set(rows.map(row => this.options.keyOf(row)))
      this.merge(rows, [...this.rows.keys()].filter(key => !storedKeys.has(key)))
      return
    }

    const keys = [...request.keys]
    if (keys.length === 0)
      return
    const rows = await table.bulkGet(keys)
    if (generation !== this.generation)
      return
    const found: Row[] = []
    const missing: string[] = []
    rows.forEach((row, index) => {
      if (row)
        found.push(row)
      else
        missing.push(keys[index])
    })
    this.merge(found, missing)
  }

  /** Applies stored versions to the copy by the conflict rule. `missing` lists keys that the table no longer holds. */
  private merge(stored: readonly Row[], missing: readonly string[]): void {
    const changes: LiveTableChange<Row>[] = []
    for (const row of stored) {
      const key = this.options.keyOf(row)
      this.observe(row.updatedAt)
      const current = this.rows.get(key)
      if (!current) {
        this.rows.set(key, row)
        changes.push({ key, row })
        continue
      }
      const order = this.compare(row, current)
      if (order > 0) {
        this.rows.set(key, row)
        changes.push({ key, row })
      }
      else if (order === 0) {
        // The same version, with newer sync bookkeeping, for example a revision after an upload.
        this.rows.set(key, row)
      }
      else if (!this.hasLocalWrite(key)) {
        // The table holds an older version than this copy: a write before a close replaced it. Store this one again.
        this.queue(key, { kind: 'put', row: current })
      }
    }
    for (const key of missing) {
      // A local write that is not committed yet creates the record again, so the copy keeps it.
      if (this.hasLocalWrite(key) || !this.rows.delete(key))
        continue
      changes.push({ key, row: undefined })
    }
    if (changes.length > 0)
      this.options.onChange(changes)
  }
}
