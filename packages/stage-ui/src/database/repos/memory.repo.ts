import type { MemoryDocumentChange } from '../../libs/memory-sync'
import type { MemoryEntry, MemoryErasureCommit, MemoryRevision, MemorySource, MemoryWrite, MemoryWritePlan } from '../../types/memory'

import { getBootProfileId, isIndexedDbAvailable, profileDatabase } from '@proj-airi/stage-shared/storage'
import { isEqual } from 'es-toolkit'
import { prefixStorage } from 'unstorage'
import { v7 as uuidv7 } from 'uuid'

import { memoryDocumentId } from '../../libs/memory-sync'
import { MAX_MERGED_IDS } from '../../libs/memory-sync/protocol'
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
  return db.transaction('rw', db.memories, async () => run())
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
  if (previous.mergedIds?.length)
    entry = { ...entry, mergedIds: [...new Set([...previous.mergedIds, ...entry.mergedIds ?? []])] }
  if (previous.body === entry.body && previous.description === entry.description) {
    return {
      ...entry,
      ...(previous.history && { history: previous.history }),
      ...(previous.requestSource && !entry.requestSource && { requestSource: previous.requestSource }),
      ...(previous.source && !entry.source && { source: previous.source }),
    }
  }
  const { description, body, updatedAt, date, source, requestSource } = previous
  const revision: MemoryRevision = { description, body, updatedAt, ...(date && { date }), ...(source && { source }), ...(requestSource && { requestSource }) }
  return { ...entry, history: [...(previous.history ?? []), revision] }
}

/** A merged member can have local evidence even when the remote device sent no conflicting edit. */
function syncedEntry(entry: MemoryEntry, previous: Map<string, MemoryEntry>, conflicts: MemoryEntry[]) {
  function revisions(id: string) {
    return conflicts.filter(item => item.id === id).reduce<MemoryEntry | undefined>((prior, copy) =>
      withHistory(copy, prior), previous.get(id))
  }
  const result = withHistory({ ...entry }, revisions(entry.id))
  if (!result.mergedIds?.length)
    return result
  const history = [...result.history ?? []]
  for (const id of result.mergedIds) {
    if (previous.get(id)?.disabled || conflicts.some(item => item.id === id && item.disabled))
      result.disabled = true
    const member = revisions(id)
    if (!member)
      continue
    const { description, body, updatedAt, source, requestSource, date } = member
    for (const revision of [...member.history ?? [], { description, body, updatedAt, source, requestSource, date }]) {
      if (!history.some(item => item.updatedAt === revision.updatedAt && item.body === revision.body
        && item.description === revision.description && item.date === revision.date
        && isEqual(item.source, revision.source) && isEqual(item.requestSource, revision.requestSource))) {
        history.push(revision)
      }
    }
  }
  if (history.length)
    result.history = history.sort((a, b) => a.updatedAt - b.updatedAt)
  return result
}

/** The caller holds the writer lock. A chat erasure also holds the profile transaction. */
async function commitErasure(commit: MemoryErasureCommit) {
  const versions = new Map(commit.versions)
  const pending = new Map(commit.pending.map(item => [item.id, item]))
  for (const id of commit.ids) {
    const stored = await records.getItemRaw<StoredMemory>(id)
    if (stored?.updatedAt !== versions.get(id))
      return false
  }
  const updatedAt = Date.now()
  await Promise.all(commit.ids.map(id => records.setItemRaw<StoredMemory>(id, pending.get(id) ?? { id, updatedAt, deleted: true, erased: true })))
  return true
}

/** Compare the version under the writer lock. A card never inherits another card's history. */
async function prepareWrite({ input, source, requestSource, expectedVersion }: MemoryWritePlan, persona: string, updatedAt: number) {
  const body = input.body.trim()
  if (!body)
    return
  const stored = input.id ? await records.getItemRaw<StoredMemory>(input.id) : undefined
  if (stored && ('deleted' in stored ? stored.erased : stored.disabled))
    return
  const own = stored && !('deleted' in stored) && stored.persona === persona ? stored : undefined
  if (expectedVersion !== undefined && own?.updatedAt !== expectedVersion)
    return
  return withHistory({
    id: own?.id ?? uuidv7(),
    description: input.description.trim(),
    body,
    persona,
    updatedAt: Math.max(updatedAt, (own?.updatedAt ?? 0) + 1),
    ...(source && { source }),
    ...(requestSource && { requestSource }),
  }, own)
}

/** What a sync run reads before it compares with the server. */
export interface MemorySyncSnapshot {
  entries: MemoryEntry[]
  versions: Map<string, number>
  erased: Set<string>
}

/** All windows share the writer lock. Sync compares stored versions again before applying remote edits. */
export const memoryRepo = {
  /** The entries that are not removed, oldest change first. */
  async list() {
    return liveEntries(await storedRecords())
  },
  async listErasedIds() {
    return erasedIds(await storedRecords())
  },
  /** Pending erasures stay available for local review but never enter the upload set. */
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
        const entries = change.entries.map(entry => syncedEntry(entry, previous, change.conflicts ?? []))
        const kept = new Set(entries.map(entry => entry.id))
        const removed = live.filter(entry => memoryDocumentId(entry.persona) === change.documentId && !kept.has(entry.id))
        const owners = entries.flatMap(entry => [entry.id, ...entry.mergedIds ?? []])
        const touched = [...owners, ...removed.map(entry => entry.id)]
        if (touched.some(id => erased.has(id) || current.get(id) !== read.get(id))
          || owners.length !== new Set(owners).size || entries.some(entry => (entry.mergedIds?.length ?? 0) > MAX_MERGED_IDS)) {
          rejected.push(change.documentId)
          continue
        }
        accepted.push({ change: { ...change, entries }, removed })
      }

      // A memory moved to another document (for example, made general) leaves its old document and appears in the new
      // one in the same batch. Do not tombstone ids that another accepted document in the batch keeps.
      const retained = new Set(accepted.flatMap(({ change }) => change.entries.map(entry => entry.id)))
      await transaction(async () => {
        const writes: Array<Promise<void>> = []

        for (const { change, removed } of accepted) {
          for (const entry of change.entries)
            writes.push(records.setItemRaw<MemoryEntry>(entry.id, entry))
          for (const entry of removed) {
            if (!retained.has(entry.id))
              writes.push(records.setItemRaw<MemoryTombstone>(entry.id, { id: entry.id, updatedAt, deleted: true }))
          }
        }
        await Promise.all(writes)
      })

      const after = await storedRecords()
      return { rejected, snapshot: { entries: liveEntries(after).filter(item => !item.erasurePending), versions: versionsOf(after), erased: erasedIds(after) } satisfies MemorySyncSnapshot }
    })
  },
  /** Imports cannot reclaim IDs reserved by a live entry, a merge or an erasure. */
  async add(entries: MemoryEntry[]) {
    await write(async () => {
      const stored = await storedRecords()
      const reserved = new Set([...erasedIds(stored), ...liveEntries(stored).flatMap(entry => [entry.id, ...entry.mergedIds ?? []])])
      await Promise.all(entries.filter(entry => !reserved.has(entry.id)).map(entry => records.setItemRaw<MemoryEntry>(entry.id, entry)))
    })
  },
  /**
   * A backup cannot resume a memory, detach a merged ID, or remove the evidence used to mask it.
   * The returned rollback only undoes records that still match the writes from this import.
   */
  async replace(entries: MemoryEntry[]) {
    return write(async () => {
      const profileId = getBootProfileId()
      const stored = await storedRecords()
      const erased = erasedIds(stored)
      const current = new Map(liveEntries(stored).map(entry => [entry.id, entry]))
      const protectedIds = new Set([...erased, ...[...current.values()].flatMap(entry =>
        [...entry.disabled ? [entry.id] : [], ...entry.mergedIds ?? []])])
      const accepted = entries.filter(entry => !protectedIds.has(entry.id) && !entry.mergedIds?.some(id => erased.has(id)))
      const incoming = new Set(accepted.map(entry => entry.id))
      const before = new Map(stored.map(item => [item.id, item]))
      const writes = new Map<string, MemoryEntry | undefined>()
      for (const item of stored) {
        if (!protectedIds.has(item.id) && !incoming.has(item.id))
          writes.set(item.id, undefined)
      }
      for (const entry of accepted) {
        const previous = current.get(entry.id)
        const next = previous?.mergedIds?.length ? { ...entry, mergedIds: previous.mergedIds } : entry
        if (!isEqual(previous, next))
          writes.set(entry.id, next)
      }
      await transaction(async () => {
        for (const [id, next] of writes) {
          if (next)
            await records.setItemRaw<MemoryEntry>(id, next)
          else
            await records.removeItem(id)
        }
      })

      return () => write(async () => {
        if (getBootProfileId() !== profileId)
          throw new Error('The profile changed during memory restore.')
        await transaction(async () => {
          for (const [id, expected] of writes) {
            const actual = await records.getItemRaw<StoredMemory>(id)
            if (!isEqual(actual ?? undefined, expected))
              continue
            const previous = before.get(id)
            if (previous)
              await records.setItemRaw<StoredMemory>(id, previous)
            else
              await records.removeItem(id)
          }
        })
      })
    })
  },
  /** An unversioned write to another card's entry creates a separate fact. */
  async write(input: MemoryWrite, persona: string, updatedAt: number, source?: MemorySource, expectedVersion?: number) {
    return write(() => transaction(async () => {
      const entry = await prepareWrite({ input, source, expectedVersion }, persona, updatedAt)
      if (entry)
        await records.setItemRaw<MemoryEntry>(entry.id, entry)
      return entry
    }))
  },
  /** Validate every target before the first write. Each update requires its own approved version. */
  async writeBatch(plans: MemoryWritePlan[], persona: string, updatedAt: number) {
    return write(() => transaction(async () => {
      const saved: MemoryEntry[] = []
      const seen = new Set<string>()
      for (const plan of plans) {
        const { id } = plan.input
        if (id !== undefined) {
          if (!id || plan.expectedVersion === undefined || seen.has(id))
            return
          seen.add(id)
        }
        const entry = await prepareWrite(plan, persona, updatedAt)
        if (!entry?.description)
          return
        saved.push(entry)
      }
      await Promise.all(saved.map(entry => records.setItemRaw<MemoryEntry>(entry.id, entry)))
      return saved
    }))
  },
  /** Sharing requires the active version the owner approved. */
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
        if (rest.length) {
          next.mergedIds = [...new Set([...next.mergedIds ?? [], ...rest.flatMap(entry => [entry.id, ...entry.mergedIds ?? []])])]
          if (next.mergedIds.length > MAX_MERGED_IDS)
            throw new Error('This merge exceeds the memory limit.')
        }
        for (const entry of rest) {
          const { body, description, source, requestSource, date, updatedAt: previousTime } = entry
          next.history = [...next.history ?? [], ...entry.history ?? [], { body, description, source, requestSource, date, updatedAt: previousTime }]
          await records.setItemRaw<MemoryTombstone>(entry.id, { id: entry.id, deleted: true, updatedAt })
        }
        next.history?.sort((a, b) => a.updatedAt - b.updatedAt)
        await records.setItemRaw<MemoryEntry>(first.id, next)
      }
    }))
  },
  /** A run can pause only its own active memory. Only Settings can resume it. */
  async setDisabled(id: string, disabled: boolean, updatedAt: number, persona?: string, expectedVersion?: number) {
    return write(async () => {
      const entry = await storedEntry(id)
      if (!entry || entry.erasurePending || (persona !== undefined && (entry.persona !== persona || !disabled || entry.updatedAt !== expectedVersion)) || Boolean(entry.disabled) === disabled)
        return false
      await records.setItemRaw<MemoryEntry>(id, { ...entry, updatedAt: Math.max(updatedAt, entry.updatedAt + 1), disabled })
      return true
    })
  },
  commitErasure,
  /** Check the preview again under the writer lock before editing any source. */
  async erase(
    ids: string[],
    expected: Map<string, number>,
    applySources?: (commit: MemoryErasureCommit) => Promise<boolean>,
    pending?: Map<string, MemoryEntry>,
    beforeCommit?: (selected: ReadonlySet<string>) => Promise<boolean>,
  ) {
    return write(async () => {
      const stored = await storedRecords()
      const versions = versionsOf(stored)
      if (ids.some(id => versions.get(id) !== expected.get(id)))
        return false
      const selected = new Set(ids)
      const entries = liveEntries(stored)
      for (const entry of entries) {
        if (!selected.has(entry.id))
          continue
        for (const id of entry.mergedIds ?? []) {
          if (!selected.has(id) && entries.some(other => other.id === id))
            return false
          selected.add(id)
        }
      }
      if (beforeCommit && !await beforeCommit(selected))
        return false
      const commit: MemoryErasureCommit = {
        ids: [...selected],
        versions: [...versions].filter(([id]) => selected.has(id)),
        pending: [...pending?.values() ?? []],
      }
      return applySources ? applySources(commit) : transaction(() => commitErasure(commit))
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
