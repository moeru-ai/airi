import type { MemoryDocumentChange } from '../../libs/memory-sync'
import type { MemoryEntry, MemoryRevision, MemorySource, MemoryWrite } from '../../types/memory'

import { getBootProfileId, isIndexedDbAvailable, profileDatabase } from '@proj-airi/stage-shared/storage'
import { prefixStorage } from 'unstorage'
import { v7 as uuidv7 } from 'uuid'

import { memoryDocumentId } from '../../libs/memory-sync'
import { listRawItems, storage } from '../storage'

/** A removed entry stays as a tombstone with the time of the removal, so a later sync can remove it on other devices. */
interface MemoryTombstone {
  id: string
  updatedAt: number
  deleted: true
  erased?: true
}

type StoredMemory = MemoryEntry | MemoryTombstone

const records = prefixStorage(storage, 'memory')

/**
 * Runs one write. Every write of every window takes this lock, so a write that reads the stored records sees every
 * write before it, and no other write lands between its read and its save.
 */
function write<T>(run: () => Promise<T>) {
  return navigator.locks.request('airi:memory', run)
}

function transaction<T>(run: () => Promise<T>) {
  if (!isIndexedDbAvailable())
    return run()
  const db = profileDatabase(getBootProfileId())
  return db.transaction('rw', db.memories, run)
}

/** The stored entry with this id, or undefined when it is missing or removed. */
async function storedEntry(id: string) {
  const stored = await records.getItemRaw<StoredMemory>(id)
  return stored && !('deleted' in stored) ? stored : undefined
}

/** Every stored record, removed ones too. */
async function storedRecords() {
  return (await listRawItems<StoredMemory>(records, '')).map(([, record]) => record)
}

function liveEntries(stored: StoredMemory[]) {
  return stored
    .filter((record): record is MemoryEntry => !('deleted' in record))
    .sort((left, right) => left.updatedAt - right.updatedAt)
}

/** The change time of each stored record by id, removed ones too. A sync run compares it to find a write during the run. */
function versionsOf(stored: StoredMemory[]) {
  return new Map(stored.map(record => [record.id, record.updatedAt]))
}

function erasedIds(stored: StoredMemory[]) {
  return new Set(stored.filter(item => 'deleted' in item ? item.erased : item.erasurePending).map(item => item.id))
}

/** Retain evidence only on the device that saw it. Sync carries the current fact, never its source messages. */
function withHistory(entry: MemoryEntry, previous?: MemoryEntry): MemoryEntry {
  if (!previous)
    return entry
  if (previous.body === entry.body && previous.description === entry.description) {
    return {
      ...entry,
      ...(previous.history && { history: previous.history }),
      ...(previous.source && !entry.source && { source: previous.source }),
    }
  }
  const { description, body, updatedAt, date, source } = previous
  const revision: MemoryRevision = { description, body, updatedAt, ...(date && { date }), ...(source && { source }) }
  return { ...entry, history: [...(previous.history ?? []), revision] }
}

/** What a sync run reads before it compares with the server. */
export interface MemorySyncSnapshot {
  entries: MemoryEntry[]
  versions: Map<string, number>
  erased: Set<string>
}

/** Long-term memory on this device, one record for each entry, keyed by the entry id. */
export const memoryRepo = {
  /** The entries that are not removed, oldest change first. */
  async list() {
    return liveEntries(await storedRecords())
  },
  /** The entries and the version of every record, for a sync run. */
  async readForSync(): Promise<MemorySyncSnapshot> {
    const stored = await storedRecords()
    return { entries: liveEntries(stored).filter(item => !item.erasurePending), versions: versionsOf(stored), erased: erasedIds(stored) }
  },
  /**
   * Writes the memories that a sync run took from the server, for each document as one unit.
   *
   * A document is skipped when a record it touches changed after `read`, for example because the character wrote a
   * memory during the run. The run reports it as rejected, and the next run compares it again.
   *
   * @returns The skipped documents and the records after the write.
   */
  async applySynced(changes: MemoryDocumentChange[], read: Map<string, number>, updatedAt: number) {
    return write(async () => {
      const stored = await storedRecords()
      const current = versionsOf(stored)
      const live = liveEntries(stored).filter(item => !item.erasurePending)
      const previous = new Map(live.map(entry => [entry.id, entry]))
      const erased = erasedIds(stored)
      const rejected: string[] = []
      const accepted: Array<{ change: MemoryDocumentChange, removed: MemoryEntry[] }> = []

      for (const change of changes) {
        const kept = new Set(change.entries.map(entry => entry.id))
        const removed = live.filter(entry => memoryDocumentId(entry.persona) === change.documentId && !kept.has(entry.id))
        const touched = [...change.entries.map(entry => entry.id), ...removed.map(entry => entry.id)]
        if (touched.some(id => erased.has(id) || current.get(id) !== read.get(id))) {
          rejected.push(change.documentId)
          continue
        }
        accepted.push({ change, removed })
      }

      // A memory moved to another document (for example, made general) leaves its old document and appears in the new
      // one in the same batch. Do not tombstone ids that another accepted document in the batch keeps.
      const retained = new Set(accepted.flatMap(({ change }) => change.entries.map(entry => entry.id)))
      const writes: Array<Promise<void>> = []

      for (const { change, removed } of accepted) {
        for (const entry of change.entries)
          writes.push(records.setItemRaw<MemoryEntry>(entry.id, withHistory(entry, previous.get(entry.id))))
        for (const entry of removed) {
          if (!retained.has(entry.id))
            writes.push(records.setItemRaw<MemoryTombstone>(entry.id, { id: entry.id, updatedAt, deleted: true }))
        }
        for (const entry of change.added) {
          const id = uuidv7()
          writes.push(records.setItemRaw<MemoryEntry>(id, { ...entry, id, updatedAt }))
        }
      }
      await Promise.all(writes)

      const after = await storedRecords()
      return { rejected, snapshot: { entries: liveEntries(after).filter(item => !item.erasurePending), versions: versionsOf(after), erased: erasedIds(after) } satisfies MemorySyncSnapshot }
    })
  },
  /** Adds entries as they are, with their ids. The move from localStorage and the import from another AI app use it. */
  async add(entries: MemoryEntry[]) {
    await write(async () => {
      const erased = erasedIds(await storedRecords())
      await Promise.all(entries.filter(entry => !erased.has(entry.id)).map(entry => records.setItemRaw<MemoryEntry>(entry.id, entry)))
    })
  },
  /** Replaces the stored entries as one operation against other windows' writes. */
  async replace(entries: MemoryEntry[]) {
    await write(async () => {
      const stored = await storedRecords()
      const erased = erasedIds(stored)
      const disabled = new Set(liveEntries(stored).filter(entry => entry.disabled).map(entry => entry.id))
      await Promise.all(stored.filter(entry => !erased.has(entry.id)).map(entry => records.removeItem(entry.id)))
      await Promise.all(entries.filter(entry => !erased.has(entry.id)).map(entry =>
        records.setItemRaw<MemoryEntry>(entry.id, disabled.has(entry.id) ? { ...entry, disabled: true } : entry)))
    })
  },
  /**
   * Saves a fact on the card of `persona`, on the stored records. An id of the card's own stored entry replaces that
   * entry. Any other id, for example of a general or a removed entry, adds a new entry with a new id.
   * Resolves to the stored entry.
   */
  async write(input: MemoryWrite, persona: string, updatedAt: number, source?: MemorySource, expectedVersion?: number) {
    return write(async () => {
      const stored = input.id ? await records.getItemRaw<StoredMemory>(input.id) : undefined
      if (stored && ('deleted' in stored ? stored.erased : stored.disabled))
        return undefined
      const own = stored && !('deleted' in stored) && stored.persona === persona ? stored : undefined
      if (expectedVersion !== undefined && own?.updatedAt !== expectedVersion)
        return undefined
      const entry: MemoryEntry = {
        id: own?.id ?? uuidv7(),
        description: input.description,
        body: input.body,
        persona,
        updatedAt: Math.max(updatedAt, (own?.updatedAt ?? 0) + 1),
        ...(source && { source }),
      }
      const next = withHistory(entry, own)
      await records.setItemRaw<MemoryEntry>(entry.id, next)
      return next
    })
  },
  /** Makes a card's stored entry general. Resolves to whether it changed. */
  async makeGeneral(id: string, updatedAt: number, expectedVersion: number) {
    return write(async () => {
      const stored = await storedEntry(id)
      if (!stored?.persona || stored.disabled || stored.updatedAt !== expectedVersion)
        return false
      const { persona: _card, ...general } = stored
      await records.setItemRaw<MemoryEntry>(id, { ...general, updatedAt: Math.max(updatedAt, stored.updatedAt + 1) })
      return true
    })
  },
  /** An approval covers the versions shown to the owner. Recheck them before applying the batch. */
  async changeGeneral(changes: Array<{ ids: string[], description: string | null, body: string | null }>, versions: Map<string, number>) {
    return write(() => transaction(async () => {
      for (const change of changes) {
        const entries: MemoryEntry[] = []
        for (const id of change.ids) {
          const current = await storedEntry(id)
          if (!current || current.persona || current.disabled || current.updatedAt !== versions.get(id))
            throw new Error('The general memory changed. Request fresh approval.')
          entries.push(current)
        }
        const [first, ...rest] = entries
        if (!first)
          continue
        const updatedAt = Math.max(Date.now(), ...entries.map(item => item.updatedAt + 1))
        if (!change.body?.trim()) {
          for (const entry of entries)
            await records.setItemRaw<MemoryEntry>(entry.id, { ...entry, disabled: true, updatedAt })
          continue
        }
        const next = withHistory({ id: first.id, updatedAt, description: change.description?.trim() ?? '', body: change.body.trim() }, first)
        for (const entry of rest) {
          const { body, description, source, date, updatedAt: previousTime } = entry
          next.history = [...next.history ?? [], ...entry.history ?? [], { body, description, source, date, updatedAt: previousTime }]
          await records.setItemRaw<MemoryTombstone>(entry.id, { id: entry.id, deleted: true, updatedAt })
        }
        next.history?.sort((a, b) => a.updatedAt - b.updatedAt)
        await records.setItemRaw<MemoryEntry>(first.id, next)
      }
    }))
  },
  /** A run can pause only its own active memory. Only Settings can resume it. */
  async setDisabled(id: string, disabled: boolean, updatedAt: number, persona?: string) {
    return write(async () => {
      const entry = await storedEntry(id)
      if (!entry || entry.erasurePending || (persona !== undefined && (entry.persona !== persona || !disabled)) || Boolean(entry.disabled) === disabled)
        return false
      await records.setItemRaw<MemoryEntry>(id, { ...entry, updatedAt: Math.max(updatedAt, entry.updatedAt + 1), disabled })
      return true
    })
  },
  /** Check the preview again under the writer lock before editing any source. */
  async erase(ids: string[], expected: Map<string, number>, applySources: () => Promise<boolean>, pending?: Map<string, MemoryEntry>) {
    return write(async () => {
      const stored = await storedRecords()
      const versions = versionsOf(stored)
      if (ids.some(id => versions.get(id) !== expected.get(id)) || !await applySources())
        return false
      const updatedAt = Date.now()
      await transaction(() => Promise.all(ids.map(id => records.setItemRaw<StoredMemory>(id, pending?.get(id) ?? { id, updatedAt, deleted: true, erased: true }))))
      return true
    })
  },
  /** Replaces each entry with a tombstone, whoever owns it. Only the owner removes entries this way, in Settings. */
  async remove(ids: string[], updatedAt: number) {
    await write(() => Promise.all(ids.map(async (id) => {
      const stored = await storedEntry(id)
      if (stored && !stored.erasurePending)
        await records.setItemRaw<MemoryTombstone>(id, { id, updatedAt, deleted: true })
    })))
  },
  /** Deletes every record, tombstones too. Only deleting all data uses it. */
  async clear() {
    await write(() => records.clear())
  },
}
