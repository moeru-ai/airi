import type { CreateDocumentSyncClientOptions } from '../document-sync'

import { chunk } from 'es-toolkit'

import * as v from 'valibot'

import { createDocumentSyncClient, DocumentSyncRequestError } from '../document-sync'
import { createDocumentRequest } from '../document-sync/client'
import { MEMORY_PROTOCOL_HEADERS, memoryIdSchema } from './protocol'

/** The account returns all erased IDs. Its write route accepts at most 1,000 distinct IDs per request. */
const MAX_ERASURE_BATCH = 1000
const erasedIdsSchema = v.object({ records: v.array(memoryIdSchema) })

/** The erasure list spans all characters on the account, including memories that moved to general memory. */
export interface MemoryErasureClient {
  erasedIds: () => Promise<string[]>
  /** Resolves only after the server commits the batch. Repeating the same IDs is safe. */
  erase: (ids: string[]) => Promise<void>
}

function memoryRequests(options: CreateDocumentSyncClientOptions) {
  return { ...options, headers: { ...options.headers, ...MEMORY_PROTOCOL_HEADERS } }
}

/** Advertises the same lifecycle capability for document reads, writes and erasures. */
export function createMemorySyncClient(options: CreateDocumentSyncClientOptions) {
  return createDocumentSyncClient(memoryRequests(options))
}

/** A snapshot can predate a permanent deletion. Always read the account markers directly. */
export function createMemoryErasureClient(options: CreateDocumentSyncClientOptions): MemoryErasureClient {
  const request = createDocumentRequest(memoryRequests(options))
  return {
    async erasedIds() {
      const response = await request('/erasures', { method: 'GET', cache: 'no-store' }, [])
      if (response.status !== 200)
        throw new DocumentSyncRequestError(response.status, response.statusText)
      return v.parse(erasedIdsSchema, await response.json()).records
    },
    async erase(ids) {
      const response = await request('/erasures', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      }, [])
      // Only a 204 confirms the transaction. A queued request cannot release pending edits.
      if (response.status !== 204)
        throw new DocumentSyncRequestError(response.status, response.statusText)
    },
  }
}

/** One account run shares confirmations across snapshots. A retry starts from the account's durable list. */
export class MemoryErasureExchange {
  private readonly confirmed = new Set<string>()

  constructor(
    private readonly client: MemoryErasureClient,
    private readonly isCurrent: () => boolean,
    private readonly reportPending?: (count: number) => void,
  ) {}

  async receive(local: ReadonlySet<string>) {
    const known = await this.client.erasedIds()
    for (const id of known)
      this.confirmed.add(id)
    return known.filter(id => !local.has(id))
  }

  /** A committed batch can erase other members of a server merge. The caller must then refresh the list. */
  async sendPending(local: ReadonlySet<string>) {
    // Imported IDs outside the server namespace stay on this device.
    const pending = [...local].filter(id => !this.confirmed.has(id) && v.is(memoryIdSchema, id))
    if (!pending.length || !this.isCurrent())
      return false

    let remaining = pending.length
    this.reportPending?.(remaining)
    for (const batch of chunk(pending, MAX_ERASURE_BATCH)) {
      if (!this.isCurrent())
        return false
      await this.client.erase(batch)
      if (!this.isCurrent())
        return false
      for (const id of batch)
        this.confirmed.add(id)
      remaining -= batch.length
      this.reportPending?.(remaining)
    }
    return true
  }
}
