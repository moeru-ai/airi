import type { AppliedLocalChanges, DocumentFields, DocumentSyncClient, LocalDocumentChanges, SyncState } from '../document-sync'
import type { DocumentFeed, DocumentMirrorStore } from './document-feed'
import type { SyncKind, SyncPushResult, SyncRunContext } from './engine'

import { createDocumentSyncClient, synchronize } from '../document-sync'
import { applyToMirror, createMirroredDocumentClient, markMirrorReady } from './document-feed'

/**
 * The local side of one field-sync feature that runs inside the account sync. The engine decides when it runs, and
 * `libs/document-sync` merges it with the account, field by field.
 *
 * `readLocal`, `readDeleted`, and `applyLocal` have the rules of {@link synchronize}.
 */
export interface DocumentCollection {
  feed: DocumentFeed
  /** The route of the feature, for example `/api/v1/recipes`. */
  path: string
  /** Returns `false` while the sync switch of the feature is off. The feed still fills the mirror then. */
  isEnabled: () => boolean
  /**
   * The documents of the account that this device syncs now, for example the setting groups whose switch is on.
   * Without it, the device syncs each document.
   */
  documentIds?: () => ReadonlySet<string>
  /** Runs before each sync of the feature, for example to read the local documents into memory. */
  prepare?: () => Promise<void>
  readLocal: () => Record<string, DocumentFields>
  /** Marks a field that holds a credential. The account seals it, and never sends it over the socket. */
  isSecretField?: (documentId: string, fieldKey: string) => boolean
  /**
   * The fields that this device syncs now, for example no credential while the switch of credentials is off. A field
   * outside it is not read, sent, taken, or removed, on either side. `readLocal` and `applyLocal` must leave it out too.
   * Without it, the device syncs each field.
   */
  isFieldSynced?: (documentId: string, fieldKey: string) => boolean
  readDeleted: (state: SyncState) => ReadonlySet<string>
  applyLocal: (changes: LocalDocumentChanges) => Promise<AppliedLocalChanges>
}

/** Where the sync state of each feature and account is stored. `database/repos/document-sync.repo.ts` is the store. */
export interface DocumentSyncStateStore {
  getState: (name: string, userId: string) => Promise<SyncState | null | undefined>
  saveState: (name: string, userId: string, state: SyncState) => Promise<void>
}

/**
 * Marks each pushed field that the collection calls secret, so the account seals it. A removal carries the mark too:
 * the account takes a change of a sealed field only with it.
 */
function sealingSecrets(base: DocumentSyncClient, isSecretField: (documentId: string, fieldKey: string) => boolean): DocumentSyncClient {
  return {
    ...base,
    push: (documentId, fields) => base.push(documentId, fields.map(field => isSecretField(documentId, field.key)
      ? { ...field, secret: true as const }
      : field)),
  }
}

/** Keeps only the documents that the device syncs now. The other documents stay in the mirror for a later switch. */
function onlyDocuments(base: DocumentSyncClient, documentIds: () => ReadonlySet<string>): DocumentSyncClient {
  return {
    ...base,
    async list() {
      const ids = documentIds()
      const snapshot = await base.list()
      return { documents: snapshot.documents.filter(document => ids.has(document.id)) }
    },
  }
}

/** The sync state of the fields of one document, by key. */
type FieldStates = SyncState['documents'][string]['fields']

/** Keeps only the fields that the device syncs now. The other fields stay in the mirror for a later switch. */
function onlyFields(base: DocumentSyncClient, isFieldSynced: (documentId: string, fieldKey: string) => boolean): DocumentSyncClient {
  return {
    ...base,
    async list() {
      const snapshot = await base.list()
      return { documents: snapshot.documents.map(document => ({ ...document, fields: document.fields.filter(field => isFieldSynced(document.id, field.key)) })) }
    },
  }
}

/**
 * Splits the sync state into the fields that this run syncs and the fields that it keeps as they are. Without the kept
 * state, the first run after a switch turns on again finds a change on both sides of each field, and the account value
 * replaces the local edit.
 */
function splitFieldStates(state: SyncState, isFieldSynced: ((documentId: string, fieldKey: string) => boolean) | undefined) {
  if (!isFieldSynced)
    return { synced: state, kept: {} as Record<string, FieldStates> }
  const synced: SyncState = { documents: {} }
  const kept: Record<string, FieldStates> = {}
  for (const [documentId, document] of Object.entries(state.documents)) {
    const fields = Object.entries(document.fields)
    synced.documents[documentId] = { ...document, fields: Object.fromEntries(fields.filter(([key]) => isFieldSynced(documentId, key))) }
    const hidden = fields.filter(([key]) => !isFieldSynced(documentId, key))
    if (hidden.length > 0)
      kept[documentId] = Object.fromEntries(hidden)
  }
  return { synced, kept }
}

/** Puts the kept field states back into the state that a run saves. */
function withKeptFields(state: SyncState, kept: Record<string, FieldStates>): SyncState {
  const documents = { ...state.documents }
  for (const [documentId, fields] of Object.entries(kept)) {
    const document = documents[documentId]
    documents[documentId] = document ? { ...document, fields: { ...fields, ...document.fields } } : { revision: 0, fields }
  }
  return { documents }
}

/**
 * A kind of the account sync for a field-sync feature without a run of its own.
 *
 * The feed fills the mirror of the feature, as for character cards. The push step of the engine then runs
 * {@link synchronize} against the mirror: it applies the account changes to the device and sends the local changes.
 * The engine reads the feed to its end before this step, so the mirror holds each document of the account.
 *
 * Use when:
 * - A feature has its documents on the account change feed and no sync of its own, for example settings and recipes.
 */
export function createDocumentCollectionKind(options: {
  collection: DocumentCollection
  mirror: DocumentMirrorStore
  states: DocumentSyncStateStore
  serverUrl: string
  fetch: typeof fetch
  /** Asks for a run. A pushed event changed a complete mirror, and only a run applies it to the device. */
  onChanged: () => void
}): SyncKind {
  const { collection, mirror, states } = options
  const { feed } = collection
  const requests = createDocumentSyncClient({ serverUrl: options.serverUrl, path: collection.path, fetch: options.fetch })
  const base = collection.isSecretField ? sealingSecrets(requests, collection.isSecretField) : requests

  async function synchronizeCollection(context: SyncRunContext): Promise<SyncPushResult> {
    await collection.prepare?.()
    if (!context.isCurrent())
      return { pending: 0, refused: [] }

    const mirrored = createMirroredDocumentClient({ base, feed, accountId: context.userId, store: mirror, isCurrent: context.isCurrent })
    const ids = collection.documentIds?.()
    const { isFieldSynced } = collection
    const documentsClient = ids ? onlyDocuments(mirrored, () => ids) : mirrored
    const client = isFieldSynced ? onlyFields(documentsClient, isFieldSynced) : documentsClient
    const stored = await states.getState(feed.name, context.userId) ?? { documents: {} }
    // A document that this device does not sync now keeps its sync state. Without it, the first run after its switch
    // turns on again finds a change on both sides of each field, and the account value replaces the local edit.
    const kept = Object.fromEntries(Object.entries(stored.documents).filter(([id]) => ids && !ids.has(id)))
    const { synced, kept: keptFields } = splitFieldStates({ documents: Object.fromEntries(Object.entries(stored.documents).filter(([id]) => !(id in kept))) }, isFieldSynced)
    const { refused } = await synchronize({
      client,
      state: synced,
      isCurrent: context.isCurrent,
      saveState: state => states.saveState(feed.name, context.userId, { documents: { ...kept, ...withKeptFields(state, keptFields).documents } }),
      readLocal: collection.readLocal,
      readDeleted: collection.readDeleted,
      applyLocal: collection.applyLocal,
    })
    // `synchronize` tells only that the account refused the content, with 400 or 413.
    return { pending: refused.length, refused: refused.map(id => ({ id, reason: 'invalid' })) }
  }

  return {
    key: feed.name,
    categories: [feed.category],

    async apply(changes, context) {
      // A pushed event ends no run, so ask for one. A page of a run asks too: the push step of this run applies the
      // page, and the next run only reads an empty feed.
      if (await applyToMirror(feed, mirror, changes, context) && collection.isEnabled())
        options.onChanged()
    },

    async push(context) {
      await markMirrorReady(feed, mirror, context)
      if (!collection.isEnabled())
        return { pending: 0, refused: [] }
      return await synchronizeCollection(context)
    },

    async reset(context) {
      await mirror.update(feed, context.userId, () => ({ ready: false, documents: {} }))
    },
  }
}
