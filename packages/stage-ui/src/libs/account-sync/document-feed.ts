import type { SyncCategory, SyncChangeSet } from '@proj-airi/server-sdk-shared/v2'

import type { DocumentSyncClient, RemoteDocument, RemoteSnapshot } from '../document-sync'
import type { SyncKind } from './engine'

/** A field-sync feature that the change feed delivers: character cards or the memories of each card. */
export interface DocumentFeed {
  /** The name of the mirror of the feature. */
  name: 'character-cards' | 'character-memories'
  category: Extract<SyncCategory, 'character-card' | 'character-memory'>
  changeSetKey: 'characterCards' | 'characterMemories'
}

export const CHARACTER_CARDS_FEED: DocumentFeed = { name: 'character-cards', category: 'character-card', changeSetKey: 'characterCards' }
export const CHARACTER_MEMORIES_FEED: DocumentFeed = { name: 'character-memories', category: 'character-memory', changeSetKey: 'characterMemories' }

/**
 * What the account holds of each document of one feature, as the feed delivered it.
 *
 * `ready` turns on after the first run that read the feed to its end. Before that the mirror can lack documents of
 * the account, so the feature reads the full list instead.
 */
export interface DocumentMirrorRecord {
  ready: boolean
  documents: Record<string, RemoteDocument>
}

/** Where the mirror of each feature and account is stored. */
export interface DocumentMirrorStore {
  get: (feed: DocumentFeed, accountId: string) => Promise<DocumentMirrorRecord>
  save: (feed: DocumentFeed, accountId: string, record: DocumentMirrorRecord) => Promise<void>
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
 */
export function createMirroredDocumentClient(options: {
  base: DocumentSyncClient
  feed: DocumentFeed
  accountId: string
  store: DocumentMirrorStore
  now?: () => number
}): DocumentSyncClient {
  const { base, feed, accountId, store } = options

  async function update(change: (record: DocumentMirrorRecord) => DocumentMirrorRecord) {
    const record = await store.get(feed, accountId)
    await store.save(feed, accountId, change(record))
  }

  return {
    async list(): Promise<RemoteSnapshot> {
      const record = await store.get(feed, accountId)
      if (record.ready)
        return { documents: Object.values(record.documents) }
      const snapshot = await base.list()
      await update(current => ({ ...current, documents: mergeMirrorDocuments(current.documents, snapshot.documents) }))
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
 * The part of the account sync for one field-sync feature.
 *
 * The feed fills the mirror of the feature, and the feature merges the mirror with its local documents in its own
 * run: the rules of a merge, a conflict copy, and a deletion stay in `libs/document-sync`. A deletion still needs a
 * local deletion record, see `reconcile`.
 */
export function createDocumentSyncKind(options: {
  feed: DocumentFeed
  store: DocumentMirrorStore
  /** Starts a run of the feature. The feed delivered a change, or the mirror became complete. */
  onChanged: () => void
}): SyncKind {
  const { feed, store } = options
  let changedSinceLastRun = false

  return {
    key: feed.name,
    categories: [feed.category],

    async apply(changes: SyncChangeSet, context) {
      const documents = changes[feed.changeSetKey] ?? []
      if (documents.length === 0)
        return
      const record = await store.get(feed, context.userId)
      if (!context.isCurrent())
        return
      await store.save(feed, context.userId, { ...record, documents: mergeMirrorDocuments(record.documents, documents) })
      changedSinceLastRun = true
    },

    // The engine calls it after the feed read reached its end. The feature sends its own changes in its run.
    async push(context) {
      const record = await store.get(feed, context.userId)
      if (!record.ready) {
        await store.save(feed, context.userId, { ...record, ready: true })
        changedSinceLastRun = true
      }
      if (changedSinceLastRun) {
        changedSinceLastRun = false
        options.onChanged()
      }
      return { pending: 0, refused: [] }
    },

    async reset(context) {
      await store.save(feed, context.userId, { ready: false, documents: {} })
    },
  }
}
