import type { SyncCategory, SyncChangesResponse } from '@proj-airi/server-sdk-shared/v2'

import { SyncChangesResponseSchema } from '@proj-airi/server-sdk-shared/v2'
import { object, optional, parse, safeParse, string } from 'valibot'

import { MEMORY_PROTOCOL_HEADERS } from '../memory-sync/protocol'

/** A response of the account that is not a success. `status` tells a refusal from a failure that can pass. */
export class AccountSyncRequestError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(message)
  }
}

const ErrorBodySchema = object({
  error: optional(string()),
  message: optional(string()),
  details: optional(object({ code: optional(string()) })),
})

/** Reads the body of a response, or throws an {@link AccountSyncRequestError} for a response that is not a success. */
export async function readAccountResponse(response: Response): Promise<unknown> {
  if (response.ok)
    return response.json()
  const body = safeParse(ErrorBodySchema, await response.json().catch(() => undefined))
  const fields = body.success ? body.output : {}
  throw new AccountSyncRequestError(response.status, fields.details?.code ?? fields.error, fields.message ?? `HTTP ${response.status}`)
}

export interface AccountSyncClientOptions {
  serverUrl: string
  /** A fetch that adds the credentials of the account. */
  fetch: typeof fetch
  /** @default 20_000 */
  requestTimeoutMs?: number
}

/** Reads the change feed of the account. See `docs/ai/adr/2026-12-06-account-sync.md`. */
export function createAccountSyncClient(options: AccountSyncClientOptions) {
  return {
    /** One page of the changes after `since`. A cursor that is not from this account rejects with status 409. */
    async readChanges(since: number, categories: readonly SyncCategory[], signal?: AbortSignal): Promise<SyncChangesResponse> {
      const url = new URL('/api/v1/sync/changes', options.serverUrl)
      url.searchParams.set('since', String(since))
      url.searchParams.set('categories', categories.join(','))
      const timeout = AbortSignal.timeout(options.requestTimeoutMs ?? 20_000)
      const response = await options.fetch(url, {
        headers: categories.includes('character-memory') ? MEMORY_PROTOCOL_HEADERS : undefined,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      return parse(SyncChangesResponseSchema, await readAccountResponse(response))
    },
  }
}

export type AccountSyncClient = ReturnType<typeof createAccountSyncClient>
