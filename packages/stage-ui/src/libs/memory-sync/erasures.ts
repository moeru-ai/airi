import type { DocumentMirrorRecord, DocumentMirrorStore } from '../account-sync/document-feed'
import type { DocumentFields, RemoteDocument, SynchronizeOptions, SynchronizeResult, SyncState } from '../document-sync'
import type { MemoryErasureClient } from './client'

import { CHARACTER_MEMORIES_FEED } from '../account-sync/document-feed'
import { synchronize } from '../document-sync'
import { MemoryErasureExchange } from './client'
import { reconcileMemories } from './reconcile'

export type { MemoryErasureClient }
export { createMemoryErasureClient, createMemorySyncClient } from './client'

function isErased(key: string, value: unknown, erased: ReadonlySet<string>) {
  if (erased.has(key.slice(1)))
    return true
  return typeof value === 'object' && value !== null && 'mergedIds' in value && Array.isArray(value.mergedIds)
    && value.mergedIds.some(id => erased.has(id))
}

/** Keeps the document revision so unrelated fields can still reconcile against their original base. */
export function withoutErasedFields(document: RemoteDocument, erased: ReadonlySet<string>): RemoteDocument {
  if (!erased.size)
    return document
  return { ...document, fields: document.fields.filter(field => !isErased(field.key, field.value, erased)) }
}

/** Filter the comparison base too. The next round must not create a conflict copy of an erased field. */
export function withoutErasedState(state: SyncState, erased: ReadonlySet<string>): SyncState {
  if (!erased.size)
    return state
  const documents: SyncState['documents'] = {}
  for (const [id, document] of Object.entries(state.documents)) {
    const fields = Object.entries(document.fields).filter(([key, field]) => !isErased(key, field.value, erased))
    documents[id] = { ...document, fields: Object.fromEntries(fields) }
  }
  return { documents }
}

/** Removes a stale device's erased fields before the planner can copy conflicts or upload a whole document. */
function retainedMemories(local: Record<string, DocumentFields>, erased: ReadonlySet<string>) {
  if (!erased.size)
    return local
  const documents: Record<string, DocumentFields> = {}
  for (const [id, fields] of Object.entries(local)) {
    const retained = Object.fromEntries(Object.entries(fields).filter(([key, value]) => !isErased(key, value, erased)))
    if (Object.keys(retained).length > 0)
      documents[id] = retained
  }
  return documents
}

export function withoutErasedMirrorFields(record: DocumentMirrorRecord, erased: ReadonlySet<string>) {
  if (!erased.size)
    return record
  const documents: Record<string, RemoteDocument> = {}
  for (const [id, document] of Object.entries(record.documents))
    documents[id] = withoutErasedFields(document, erased)
  return { ...record, documents }
}

/** Purges the account mirror even if the device currently reads the full document list. */
export async function scrubMemoryMirror(store: DocumentMirrorStore, ownerId: string, erased: ReadonlySet<string>) {
  if (!erased.size)
    return
  await store.update(CHARACTER_MEMORIES_FEED, ownerId, record => withoutErasedMirrorFields(record, erased))
}

export interface SynchronizeMemoryOptions extends SynchronizeOptions {
  erasureClient: MemoryErasureClient
  mirror: { store: DocumentMirrorStore, ownerId: string }
  /** Permanent local markers double as a durable outbox until the account returns the same ids. */
  erased: ReadonlySet<string>
  /** Refreshes the local snapshot and returns all known erasures, including IDs from offline merges. */
  applyErased: (ids: string[]) => Promise<void | ReadonlySet<string>>
  /** Counts only local ids the account has not confirmed. Offline devices track their own progress. */
  reportPending?: (count: number) => void
}

/**
 * Reads the account's permanent deletions after each snapshot, including stale feed snapshots.
 * A failed request stops the round before it can generate a conflict copy or upload a stale edit.
 * The next run compares the local markers with the server again.
 */
export async function synchronizeMemoryDocuments(options: SynchronizeMemoryOptions): Promise<SynchronizeResult> {
  const { client, erasureClient, isCurrent, mirror } = options
  const erased = new Set(options.erased)
  const exchange = new MemoryErasureExchange(erasureClient, isCurrent, options.reportPending)

  async function exchangeErasures() {
    while (isCurrent()) {
      const incoming = await exchange.receive(erased)
      if (!isCurrent())
        return
      if (incoming.length) {
        const expanded = await options.applyErased(incoming)
        for (const id of incoming)
          erased.add(id)
        if (expanded) {
          for (const id of expanded)
            erased.add(id)
        }
      }
      if (!isCurrent())
        return

      await scrubMemoryMirror(mirror.store, mirror.ownerId, erased)
      if (!await exchange.sendPending(erased))
        return
      // A server merge can erase more IDs. Read those IDs before the planner uses the snapshot.
    }
  }

  const result = await synchronize({
    ...options,
    client: {
      ...client,
      async list() {
        const snapshot = await client.list()
        await exchangeErasures()
        if (!isCurrent())
          return { documents: [] }
        return { documents: snapshot.documents.map(document => withoutErasedFields(document, erased)) }
      },
    },
    readLocal: () => retainedMemories(options.readLocal(), erased),
    readDeleted: state => options.readDeleted(withoutErasedState(state, erased)),
    reconcile: input => reconcileMemories({ ...input, state: withoutErasedState(input.state, erased) }),
    saveState: state => options.saveState(withoutErasedState(state, erased)),
  })
  return { ...result, state: withoutErasedState(result.state, erased) }
}
