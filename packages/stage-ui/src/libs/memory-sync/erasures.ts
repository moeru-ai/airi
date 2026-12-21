import type { DocumentMirrorStore } from '../account-sync/document-feed'
import type { CreateDocumentSyncClientOptions, DocumentFields, RemoteDocument, SynchronizeOptions, SynchronizeResult, SyncState } from '../document-sync'

import * as v from 'valibot'

import { CHARACTER_MEMORIES_FEED } from '../account-sync/document-feed'
import { createDocumentSyncClient, synchronize } from '../document-sync'
import { createDocumentRequest } from '../document-sync/client'
import { MEMORY_PROTOCOL_HEADERS } from './protocol'

const erasedIdsSchema = v.object({
  records: v.array(v.pipe(v.string(), v.regex(/^[\w-]{1,64}$/))),
})

/** The account keeps erased ids across moves between characters and general memory. */
export interface MemoryErasureClient {
  erasedIds: () => Promise<string[]>
  /** The server accepts a repeat after a timeout or a lost response. */
  erase: (ids: string[]) => Promise<void>
}

/** Signals that local conflict resolution honors the server's permanent erasures. */
export function createMemorySyncClient(options: CreateDocumentSyncClientOptions) {
  return createDocumentSyncClient({ ...options, headers: { ...options.headers, ...MEMORY_PROTOCOL_HEADERS } })
}

/** Receives permanent erasures separately from document history and the account feed. */
export function createMemoryErasureClient(options: CreateDocumentSyncClientOptions): MemoryErasureClient {
  const request = createDocumentRequest({ ...options, headers: { ...options.headers, ...MEMORY_PROTOCOL_HEADERS } })
  return {
    async erasedIds() {
      const response = await request('/erasures', { method: 'GET' }, [])
      return v.parse(erasedIdsSchema, await response.json()).records
    },
    async erase(ids) {
      await request('/erasures', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      }, [])
    },
  }
}

/** Keeps the document revision so unrelated fields can still reconcile against their original base. */
export function withoutErasedFields(document: RemoteDocument, erased: ReadonlySet<string>): RemoteDocument {
  if (!document.fields.some(field => erased.has(field.key.slice(1))))
    return document
  return { ...document, fields: document.fields.filter(field => !erased.has(field.key.slice(1))) }
}

function retainedFields<T>(fields: Record<string, T>, erased: ReadonlySet<string>) {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !erased.has(key.slice(1))))
}

/** Removes the last agreed values of erased memories from the local comparison state. */
export function withoutErasedState(state: SyncState, erased: ReadonlySet<string>): SyncState {
  if (!erased.size)
    return state
  const documents: SyncState['documents'] = {}
  for (const [id, document] of Object.entries(state.documents))
    documents[id] = { ...document, fields: retainedFields(document.fields, erased) }
  return { documents }
}

/** Removes a stale device's erased fields before the planner can copy conflicts or upload a whole document. */
function retainedMemories(local: Record<string, DocumentFields>, erased: ReadonlySet<string>) {
  if (!erased.size)
    return local
  const documents: Record<string, DocumentFields> = {}
  for (const [id, fields] of Object.entries(local)) {
    const retained = retainedFields(fields, erased)
    if (Object.keys(retained).length > 0)
      documents[id] = retained
  }
  return documents
}

/** Purges the account mirror even if the device currently reads the full document list. */
export async function scrubMemoryMirror(store: DocumentMirrorStore, ownerId: string, erased: ReadonlySet<string>) {
  if (!erased.size)
    return
  await store.update(CHARACTER_MEMORIES_FEED, ownerId, (record) => {
    const documents: Record<string, RemoteDocument> = {}
    for (const [id, document] of Object.entries(record.documents))
      documents[id] = withoutErasedFields(document, erased)
    return { ...record, documents }
  })
}

export interface SynchronizeMemoryOptions extends SynchronizeOptions {
  erasureClient: MemoryErasureClient
  mirror: { store: DocumentMirrorStore, ownerId: string }
  /** Permanent local markers double as a durable outbox until the account returns the same ids. */
  erased: ReadonlySet<string>
  /** Erases the records and refreshes the snapshot that readLocal and applyLocal use. */
  applyErased: (ids: string[]) => Promise<void>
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
  const result = await synchronize({
    ...options,
    client: {
      ...client,
      async list() {
        const snapshot = await client.list()
        if (!isCurrent())
          return { documents: [] }

        const known = new Set(await erasureClient.erasedIds())
        if (!isCurrent())
          return { documents: [] }

        const pending = [...erased].filter(id => !known.has(id))
        options.reportPending?.(pending.length)
        const incoming = [...known].filter(id => !erased.has(id))
        if (incoming.length) {
          await options.applyErased(incoming)
          for (const id of incoming)
            erased.add(id)
        }
        if (!isCurrent())
          return { documents: [] }

        await scrubMemoryMirror(mirror.store, mirror.ownerId, erased)
        // The server limits each erasure request to 1,000 unique ids.
        for (let i = 0; i < pending.length; i += 1000) {
          if (!isCurrent())
            return { documents: [] }
          const batch = pending.slice(i, i + 1000)
          await erasureClient.erase(batch)
          if (isCurrent())
            options.reportPending?.(pending.length - i - batch.length)
        }

        return { documents: snapshot.documents.map(document => withoutErasedFields(document, erased)) }
      },
    },
    readLocal: () => retainedMemories(options.readLocal(), erased),
    readDeleted: state => options.readDeleted(withoutErasedState(state, erased)),
    saveState: state => options.saveState(withoutErasedState(state, erased)),
  })
  return { ...result, state: withoutErasedState(result.state, erased) }
}
