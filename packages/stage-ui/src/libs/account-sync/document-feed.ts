import type { DocumentSyncCategory, SyncChangeSet } from '@proj-airi/server-sdk-shared/v2'

import type { DocumentSyncClient, RemoteDocument, RemoteSnapshot } from '../document-sync'
import type { SyncApplyOrigin, SyncKind, SyncRunContext } from './engine'

import { documentChangeSetKeys } from '@proj-airi/server-sdk-shared/v2'

import { MEMORY_PROTOCOL_VERSION } from '../memory-sync/protocol'

/** A field-sync feature that the change feed delivers, for example character cards, settings, or recipes. */
export interface DocumentFeed<Category extends DocumentSyncCategory = DocumentSyncCategory> {
  /** The name of the mirror and of the sync state of the feature. */
  name: string
  category: Category
  changeSetKey: typeof documentChangeSetKeys[Category]
}

function documentFeed<Category extends DocumentSyncCategory>(name: string, category: Category): DocumentFeed<Category> {
  return { name, category, changeSetKey: documentChangeSetKeys[category] }
}

export const CHARACTER_CARDS_FEED = documentFeed('character-cards', 'character-card')
export const CHARACTER_MEMORIES_FEED = documentFeed('character-memories', 'character-memory')
/** One document for each sync group of the settings, one field for each setting. */
export const SETTINGS_FEED = documentFeed('settings', 'setting')
/** One document for each recipe. */
export const RECIPES_FEED = documentFeed('recipes', 'recipe')

/**
 * What the account holds of each document of one feature, as the feed delivered it.
 *
 * `ready` turns on after the first run that read the feed to its end. Before that the mirror can lack documents of
 * the account, so the feature reads the full list instead.
 */
export interface DocumentMirrorRecord {
  ready: boolean
  /** A feed cursor can advance without protected memories. Only a full list verifies their protocol. */
  memoryProtocol?: string
  documents: Record<string, RemoteDocument>
}

function needsMemorySnapshot(feed: DocumentFeed, record: DocumentMirrorRecord) {
  return feed.category === 'character-memory' && record.memoryProtocol !== MEMORY_PROTOCOL_VERSION
}

/** Where the mirror of each feature and account is stored. */
export interface DocumentMirrorStore {
  get: (feed: DocumentFeed, accountId: string) => Promise<DocumentMirrorRecord>
  /**
   * Reads, changes, and writes the record as one step. The feed and the run of the feature both write the mirror,
   * so a separate read and write would let one of them replace the change of the other.
   */
  update: (feed: DocumentFeed, accountId: string, change: (record: DocumentMirrorRecord) => DocumentMirrorRecord) => Promise<void>
}

/** Keeps the newer copy of each document. A push answer and a feed page can arrive in either order. */
export function mergeMirrorDocuments(current: Record<string, RemoteDocument>, incoming: readonly RemoteDocument[]) {
  const next = { ...current }
  for (const document of incoming) {
    const stored = next[document.id]
    if (!stored || stored.revision <= document.revision)
      next[document.id] = document
  }
  return next
}

/**
 * A document client that reads the documents of the account from the mirror that the change feed fills.
 *
 * Writes still go to the routes of the feature, and their answers update the mirror. Before the first complete feed
 * read, `list` reads the full list and stores it as the mirror.
 *
 * Use when:
 * - The account sync runs, so the feed already delivers each change of the feature.
 *
 * Expects:
 * - One run of the feature at a time, as `libs/sync-runner` gives.
 * - `isCurrent` returns `false` after a sign-out or an account change. A request then sends the credentials of
 *   another account, so its answer must not reach the mirror of `accountId`.
 */
export function createMirroredDocumentClient(options: {
  base: DocumentSyncClient
  feed: DocumentFeed
  accountId: string
  store: DocumentMirrorStore
  isCurrent: () => boolean
  /**
   * Reads a full snapshot after a change of sync preferences. The mirror can lack changes from that interval.
   * @default false
   */
  forceRefresh?: boolean
  now?: () => number
}): DocumentSyncClient {
  const { base, feed, accountId, store, isCurrent } = options

  // Each await can end with another account signed in, so check right before the mirror write.
  const update = async (change: (record: DocumentMirrorRecord) => DocumentMirrorRecord) => {
    if (isCurrent())
      await store.update(feed, accountId, record => isCurrent() ? change(record) : record)
  }

  return {
    async list(): Promise<RemoteSnapshot> {
      const record = options.forceRefresh ? undefined : await store.get(feed, accountId)
      // A switch or an account change can invalidate the run during the mirror read.
      if (!isCurrent())
        return { documents: [] }
      if (record?.ready && !needsMemorySnapshot(feed, record))
        return { documents: Object.values(record.documents) }
      const snapshot = await base.list()
      await update(current => ({
        ...current,
        ...(feed.category === 'character-memory' ? { memoryProtocol: MEMORY_PROTOCOL_VERSION } : {}),
        documents: mergeMirrorDocuments(current.documents, snapshot.documents),
      }))
      return snapshot
    },

    async push(documentId, fields) {
      const result = await base.push(documentId, fields)
      await update(current => ({ ...current, documents: mergeMirrorDocuments(current.documents, [result.document]) }))
      return result
    },

    async remove(documentId, revision) {
      const removed = await base.remove(documentId, revision)
      if (removed) {
        // The server answers a deletion without the document. Its deletion takes the next revision.
        const deletedAt = new Date((options.now ?? Date.now)()).toISOString()
        await update(current => ({
          ...current,
          documents: mergeMirrorDocuments(current.documents, [{ id: documentId, revision: revision + 1, deletedAt, fields: [] }]),
        }))
      }
      return removed
    },

    history: (documentId, historyOptions) => base.history(documentId, historyOptions),
    snapshot: (documentId, revision) => base.snapshot(documentId, revision),
  }
}

/**
 * Merges the documents of a feed page or a pushed event into the mirror of the feature.
 *
 * @returns Whether the mirror was complete before the change, so the feature can read it now. `undefined` when the
 * change set has no document of the feature, or the run stopped.
 */
export async function applyToMirror(feed: DocumentFeed, store: DocumentMirrorStore, changes: SyncChangeSet, context: SyncRunContext) {
  const documents = changes[feed.changeSetKey]
  if (!documents?.length || !context.isCurrent())
    return undefined
  let ready = false
  await store.update(feed, context.userId, (record) => {
    if (!context.isCurrent())
      return record
    ready = record.ready
    return { ...record, documents: mergeMirrorDocuments(record.documents, documents) }
  })
  return context.isCurrent() ? ready : undefined
}

/** Marks the feed complete. The feature also needs a run if its memory snapshot has not been verified. */
export async function markMirrorReady(feed: DocumentFeed, store: DocumentMirrorStore, context: SyncRunContext) {
  if (!context.isCurrent())
    return false
  let becameReady = false
  await store.update(feed, context.userId, (record) => {
    if (!context.isCurrent())
      return record
    becameReady = !record.ready || needsMemorySnapshot(feed, record)
    return record.ready ? record : { ...record, ready: true }
  })
  return becameReady
}

/**
 * The part of the account sync for one field-sync feature.
 *
 * The feed fills the mirror of the feature, and the feature merges the mirror with its local documents in its own
 * run: the rules of a merge, a conflict copy, and a deletion stay in `libs/document-sync`. A deletion still needs a
 * local deletion record, see `reconcile`.
 */
export function createDocumentSyncKind(options: {
  feed: DocumentFeed
  store: DocumentMirrorStore
  isEnabled?: () => boolean
  /** Starts a run of the feature. The feed delivered a change, or the mirror became complete. */
  onChanged: () => void
}): SyncKind {
  const { feed, store } = options
  /** A change of a feed page waits for the end of the read. A pushed event starts the run of the feature at once. */
  let changedSinceLastRun = false

  return {
    key: feed.name,
    categories: [feed.category],
    isEnabled: options.isEnabled,

    async apply(changes: SyncChangeSet, context, origin?: SyncApplyOrigin) {
      const ready = await applyToMirror(feed, store, changes, context)
      const erasuresChanged = feed.category === 'character-memory' && changes.memoryErasuresChanged
      if (!context.isCurrent() || (ready === undefined && !erasuresChanged))
        return
      changedSinceLastRun = true
      // An erasure event needs no document. The memory run reads the markers directly from the account.
      // A page waits for `push` because a later page can hold a deletion of the same document.
      if ((ready || erasuresChanged) && origin === 'event') {
        changedSinceLastRun = false
        options.onChanged()
      }
    },

    // The engine calls it after a read to the end of the feed, so the mirror holds each document of the account now.
    // The feature sends its own changes in its run.
    async push(context) {
      // Mark the mirror first. `||=` skips its right side when a change waits.
      const becameReady = await markMirrorReady(feed, store, context)
      if (context.isCurrent() && (changedSinceLastRun || becameReady)) {
        changedSinceLastRun = false
        options.onChanged()
      }
      return { pending: 0, refused: [] }
    },

    async reset(context) {
      if (context.isCurrent())
        await store.update(feed, context.userId, record => context.isCurrent() ? { ready: false, documents: {} } : record)
    },
  }
}
