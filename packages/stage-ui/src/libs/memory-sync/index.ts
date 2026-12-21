import type { MemoryEntry } from '../../types/memory'
import type { DocumentFields, LocalDocumentChanges, SyncState } from '../document-sync'

import { isEqual } from 'es-toolkit'
import { boolean, number, object, optional, safeParse, string } from 'valibot'

export type { MemoryErasureClient, SynchronizeMemoryOptions } from './erasures'
export { createMemoryErasureClient, createMemorySyncClient, scrubMemoryMirror, synchronizeMemoryDocuments, withoutErasedFields, withoutErasedState } from './erasures'

/** The document of the memories that belong to no card. Card ids are nanoids, which never contain `~`. */
export const GENERAL_MEMORY_DOCUMENT_ID = '~general'

/** The synchronized part of one memory. The document id holds the card, and the field key holds the id. */
const memoryValueSchema = object({
  description: string(),
  body: string(),
  date: optional(string()),
  disabled: optional(boolean()),
  updatedAt: number(),
})

/** The document that holds the memories of a card, or the general memories. */
export function memoryDocumentId(persona: string | undefined) {
  return persona ?? GENERAL_MEMORY_DOCUMENT_ID
}

function personaOf(documentId: string) {
  return documentId === GENERAL_MEMORY_DOCUMENT_ID ? undefined : documentId
}

/** Splits the memories into one document for each card and one for the general memories. One field is one memory. */
export function splitMemories(entries: readonly MemoryEntry[]): Record<string, DocumentFields> {
  const documents: Record<string, DocumentFields> = {}
  for (const entry of entries) {
    const documentId = memoryDocumentId(entry.persona)
    documents[documentId] ??= {}
    documents[documentId][`/${entry.id}`] = {
      description: entry.description,
      body: entry.body,
      ...(entry.date ? { date: entry.date } : {}),
      ...(entry.disabled ? { disabled: true } : {}),
      updatedAt: entry.updatedAt,
    }
  }
  return documents
}

/**
 * The memory documents that this device emptied on purpose.
 *
 * A memory document has no record of its own. It holds the memories of one card, and each memory keeps a record on
 * this device: a live entry, or a tombstone after a removal. A synchronized document that is gone from `local` counts
 * as deleted only when this device holds a record of one of its memories. When the device holds none of them, the
 * memories were lost or never downloaded, and the run takes them from the server.
 *
 * @param state The sync state of the run.
 * @param local The documents that `splitMemories` returns for the live entries.
 * @param recordIds The ids of every stored memory record, tombstones too.
 */
export function deletedMemoryDocuments(state: SyncState, local: Record<string, DocumentFields>, recordIds: ReadonlySet<string>): Set<string> {
  const deleted = new Set<string>()
  for (const [documentId, document] of Object.entries(state.documents)) {
    if (local[documentId])
      continue
    if (Object.keys(document.fields).some(key => key.startsWith('/') && recordIds.has(key.slice(1))))
      deleted.add(documentId)
  }
  return deleted
}

/**
 * Joins the fields of one document into memories. A field with another shape is left out and reported, so the caller
 * can keep the local document instead of losing the memory.
 */
export function joinMemories(documentId: string, fields: DocumentFields): { entries: MemoryEntry[], invalid: boolean } {
  const persona = personaOf(documentId)
  const entries: MemoryEntry[] = []
  let invalid = false
  for (const [key, value] of Object.entries(fields)) {
    const parsed = safeParse(memoryValueSchema, value)
    if (!key.startsWith('/') || !parsed.success) {
      invalid = true
      continue
    }
    const { date, ...memory } = parsed.output
    entries.push({ id: key.slice(1), ...memory, ...(date ? { date } : {}), ...(persona ? { persona } : {}) })
  }
  return { entries, invalid }
}

/** The memories that one run writes to the device, by document. */
export interface MemoryDocumentChange {
  documentId: string
  /** The memories of the document after the change. A memory of the document that is not here is removed. */
  entries: MemoryEntry[]
  /** Active memories from a lost conflict. They are added under new ids. */
  added: Array<Omit<MemoryEntry, 'id'>>
}

/**
 * Turns the changes of a run into the memories of each touched document.
 *
 * A conflict copy holds the local document that lost. Only its memories that differ from the result come back, as new
 * memories. A pause on either side keeps the original id disabled across a concurrent edit.
 *
 * @returns The changes, and the documents whose content is invalid. The caller rejects those documents.
 */
export function memoryChangesOf(changes: LocalDocumentChanges): { documents: MemoryDocumentChange[], invalid: string[] } {
  const documents = new Map<string, MemoryDocumentChange>()
  const invalid: string[] = []

  for (const [documentId, fields] of Object.entries(changes.upserts)) {
    const joined = joinMemories(documentId, fields)
    if (joined.invalid) {
      invalid.push(documentId)
      continue
    }
    documents.set(documentId, { documentId, entries: joined.entries, added: [] })
  }

  for (const documentId of changes.removals)
    documents.set(documentId, { documentId, entries: [], added: [] })

  for (const copy of changes.conflictCopies) {
    const result = changes.upserts[copy.documentId] ?? {}
    const lost = Object.fromEntries(Object.entries(copy.fields).filter(([key, value]) => !isEqual(result[key], value)))
    const { entries } = joinMemories(copy.documentId, lost)
    if (entries.length === 0)
      continue
    const change = documents.get(copy.documentId)
    // A conflict copy of a document that the run could not read stays out. The rejected document keeps its content.
    if (!change)
      continue
    const merged = new Map(change.entries.map(entry => [entry.id, entry]))
    for (const { id, ...entry } of entries) {
      const current = merged.get(id)
      // Keep the merged text. The next round publishes a local pause over the remote edit.
      if (current && (entry.disabled || current.disabled)) {
        current.disabled = true
        continue
      }
      change.added.push(entry)
    }
  }

  return { documents: [...documents.values()], invalid }
}
