import type { MemoryDocumentChange } from '../../libs/memory-sync'
import type { MemoryEntry, MemoryWrite } from '../../types/memory'

import { prefixStorage } from 'unstorage'
import { v7 as uuidv7 } from 'uuid'

import { memoryDocumentId } from '../../libs/memory-sync'
import { listRawItems, storage } from '../storage'

/** A removed entry stays as a tombstone with the time of the removal, so a later sync can remove it on other devices. */
interface MemoryTombstone {
  id: string
  updatedAt: number
  deleted: true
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

/** What a sync run reads before it compares with the server. */
export interface MemorySyncSnapshot {
  entries: MemoryEntry[]
  versions: Map<string, number>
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
    return { entries: liveEntries(stored), versions: versionsOf(stored) }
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
      const live = liveEntries(stored)
      const rejected: string[] = []
      const accepted: Array<{ change: MemoryDocumentChange, removed: MemoryEntry[] }> = []

      for (const change of changes) {
        const kept = new Set(change.entries.map(entry => entry.id))
        const removed = live.filter(entry => memoryDocumentId(entry.persona) === change.documentId && !kept.has(entry.id))
        const touched = [...change.entries.map(entry => entry.id), ...removed.map(entry => entry.id)]
        if (touched.some(id => current.get(id) !== read.get(id))) {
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
          writes.push(records.setItemRaw<MemoryEntry>(entry.id, entry))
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
      return { rejected, snapshot: { entries: liveEntries(after), versions: versionsOf(after) } satisfies MemorySyncSnapshot }
    })
  },
  /** Adds entries as they are, with their ids. The move from localStorage and the import from another AI app use it. */
  async add(entries: MemoryEntry[]) {
    await write(() => Promise.all(entries.map(entry => records.setItemRaw<MemoryEntry>(entry.id, entry))))
  },
  /** Replaces the stored entries as one operation against other windows' writes. */
  async replace(entries: MemoryEntry[]) {
    await write(async () => {
      await records.clear()
      await Promise.all(entries.map(entry => records.setItem<MemoryEntry>(entry.id, entry)))
    })
  },
  /**
   * Saves a fact on the card of `persona`, on the stored records. An id of the card's own stored entry replaces that
   * entry. Any other id, for example of a general or a removed entry, adds a new entry with a new id.
   * Resolves to the stored entry.
   */
  async write(input: MemoryWrite, persona: string, updatedAt: number) {
    return write(async () => {
      const own = input.id ? await storedEntry(input.id) : undefined
      const entry: MemoryEntry = {
        id: own?.persona === persona ? own.id : uuidv7(),
        description: input.description,
        body: input.body,
        persona,
        updatedAt,
      }
      await records.setItemRaw<MemoryEntry>(entry.id, entry)
      return entry
    })
  },
  /** Makes a card's stored entry general. Resolves to whether it changed. */
  async makeGeneral(id: string, updatedAt: number) {
    return write(async () => {
      const stored = await storedEntry(id)
      if (!stored?.persona)
        return false
      const { persona: _card, ...general } = stored
      await records.setItemRaw<MemoryEntry>(id, { ...general, updatedAt })
      return true
    })
  },
  /**
   * Replaces the entry with a tombstone when it still belongs to the card of `persona`. General memories belong to the
   * owner, so a run cannot forget them. Resolves to whether it removed the entry.
   */
  async forget(id: string, persona: string, updatedAt: number) {
    return write(async () => {
      if ((await storedEntry(id))?.persona !== persona)
        return false
      await records.setItemRaw<MemoryTombstone>(id, { id, updatedAt, deleted: true })
      return true
    })
  },
  /** Replaces each entry with a tombstone, whoever owns it. Only the owner removes entries this way, in Settings. */
  async remove(ids: string[], updatedAt: number) {
    await write(() => Promise.all(ids.map(id => records.setItemRaw<MemoryTombstone>(id, { id, updatedAt, deleted: true }))))
  },
  /**
   * Applies owner-approved rewrites, merges, and forgets on general entries under the write lock.
   * Each change runs only when every target id is still a live general entry, so a concurrent removal in another
   * window is never resurrected and tombstones plus replacements persist in one batch.
   */
  async changeGeneral(changes: Array<{ ids: string[], description: string | null, body: string | null }>, updatedAt: number) {
    return write(async () => {
      const consumed = new Set<string>()
      const removedIds: string[] = []
      const added: MemoryEntry[] = []

      for (const change of changes) {
        if (!change.ids.length || change.ids.some(id => consumed.has(id)))
          continue
        const liveTargets = await Promise.all(change.ids.map(id => storedEntry(id)))
        if (liveTargets.some(entry => !entry || entry.persona))
          continue
        for (const id of change.ids)
          consumed.add(id)
        removedIds.push(...change.ids)
        const body = change.body?.trim()
        if (body) {
          added.push({
            id: uuidv7(),
            description: change.description?.trim() ?? '',
            body,
            updatedAt,
          })
        }
      }

      if (!removedIds.length)
        return []

      await Promise.all([
        ...removedIds.map(id => records.setItemRaw<MemoryTombstone>(id, { id, updatedAt, deleted: true })),
        ...added.map(entry => records.setItemRaw<MemoryEntry>(entry.id, entry)),
      ])
      return [...removedIds, ...added.map(entry => entry.id)]
    })
  },
  /** Deletes every record, tombstones too. Only deleting all data uses it. */
  async clear() {
    await write(() => records.clear())
  },
}
