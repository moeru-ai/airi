import type { AccountFileKind, SyncFile } from '@proj-airi/server-sdk-shared/v2'

import type { DownloadSource, UploadTarget } from '../file-transfer/transfer'

import { SyncFileSchema } from '@proj-airi/server-sdk-shared/v2'
import { literal, nullable, number, object, parse, record, string } from 'valibot'

import { readAccountResponse } from './client'

const UploadTargetSchema = object({
  uploadId: string(),
  method: literal('PUT'),
  url: string(),
  headers: record(string(), string()),
})

const ReserveResponseSchema = object({ upload: nullable(UploadTargetSchema) })

const DownloadResponseSchema = object({
  url: string(),
  byteSize: number(),
  sha256: string(),
})

/** What a device sends to reserve the upload of one file. `requestId` makes a repeated request reserve nothing twice. */
export interface AccountFileUploadRequest {
  id: string
  requestId: string
  kind: AccountFileKind
  name: string
  contentType: string
  byteSize: number
  sha256: string
  /** Data of the file that only the client reads. The account stores at most 4 KiB of JSON. */
  metadata: Record<string, unknown> | null
}

/** The fields that an update sets. `metadata` replaces the stored metadata. */
export interface AccountFileUpdate {
  name: string
  metadata: Record<string, unknown> | null
}

export interface AccountFileClientOptions {
  serverUrl: string
  /** A fetch that adds the credentials of the account. */
  fetch: typeof fetch
  /** @default 20_000 */
  requestTimeoutMs?: number
}

/**
 * The file directory of the account, at `/api/v1/files`. The bytes go to object storage with a signed link, and the
 * change feed lists the files. See `server/docs/ai/adr/2026-12-18-account-documents-and-files.md`.
 *
 * Each method throws an `AccountSyncRequestError` for a response that is not a success.
 */
export function createAccountFileClient(options: AccountFileClientOptions) {
  const timeout = options.requestTimeoutMs ?? 20_000

  async function request(path: string, init: RequestInit = {}) {
    const url = new URL(`/api/v1/files${path}`, options.serverUrl)
    const response = await options.fetch(url, {
      ...init,
      headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
      signal: AbortSignal.timeout(timeout),
    })
    // A deletion answers 204 without a body.
    if (response.status === 204)
      return undefined
    return readAccountResponse(response)
  }

  return {
    /** Reserves quota and signs a write-once upload. `null` when the account already stores the same bytes. */
    async reserveUpload(input: AccountFileUploadRequest): Promise<(UploadTarget & { uploadId: string }) | null> {
      const body = await request('/uploads', { method: 'POST', body: JSON.stringify(input) })
      return parse(ReserveResponseSchema, body).upload
    },

    /** Checks the stored bytes and publishes the file. A second call after a success returns the same file. */
    async completeUpload(uploadId: string): Promise<SyncFile> {
      return parse(SyncFileSchema, await request(`/uploads/${encodeURIComponent(uploadId)}/complete`, { method: 'POST' }))
    },

    /** A short-lived link to the bytes, with the size and the SHA-256 to check them. */
    async createDownload(id: string): Promise<DownloadSource> {
      return parse(DownloadResponseSchema, await request(`/${encodeURIComponent(id)}/download`, { method: 'POST' }))
    },

    /** Sets the name and the metadata of a file. A revision that is not the latest one rejects with status 409. */
    async update(id: string, update: AccountFileUpdate, revision: number): Promise<SyncFile> {
      return parse(SyncFileSchema, await request(`/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ ...update, revision }) }))
    },

    /** Deletes a file. A revision that is not the latest one rejects with status 409. */
    async remove(id: string, revision: number): Promise<void> {
      await request(`/${encodeURIComponent(id)}?revision=${revision}`, { method: 'DELETE' })
    },
  }
}

export type AccountFileClient = ReturnType<typeof createAccountFileClient>
