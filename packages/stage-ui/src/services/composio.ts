import type { StageApiClient } from '../composables/api'
import type { ComposioSyncedSettings, ComposioToolkitRecord } from './composio-merge'

import { errorMessageFrom } from '@moeru/std'

import * as v from 'valibot'

import { normalizeToolkitSlug } from './composio-merge'

/** Default Composio v3.1 API origin used by direct client-side BYOK connections. */
export const DEFAULT_COMPOSIO_BASE_URL = 'https://backend.composio.dev'

/** Default Composio Connect hosted MCP URL for desktop MCP users. */
export const COMPOSIO_CONNECT_MCP_URL = 'https://connect.composio.dev/mcp'

const DEFAULT_TIMEOUT_MS = 20_000

export interface ComposioListToolkitsOptions {
  search?: string
  connectedOnly?: boolean
  toolkits?: string[]
  limit?: number
  cursor?: string
}

export interface ComposioListToolkitsResponse {
  records: ComposioToolkitRecord[]
  nextCursor: string | null
  totalPages: number
}

export interface ComposioInitiateConnectionResponse {
  connectedAccountId: string
  redirectUrl: string | null
  toolkit: string
}

export interface ComposioDiscoveredTool {
  toolSlug: string
  toolkit: string
  description: string | null
  inputSchema: Record<string, unknown> | null
}

export interface ComposioSearchToolsResponse {
  success: boolean
  error: string | null
  tools: ComposioDiscoveredTool[]
  toolkitStatuses: Array<{
    toolkit: string
    hasActiveConnection: boolean
    statusMessage: string
  }>
  guidance: string[]
}

export interface ComposioExecuteToolResponse {
  resultType: 'completed' | 'failed' | 'blocked'
  data: Record<string, unknown>
  error: string | null
  logId: string
}

export interface ComposioSettingsEnvelope {
  settings: ComposioSyncedSettings | null
  updatedAt: string | null
}

export interface ComposioBackendAdapter {
  listToolkits: (options?: ComposioListToolkitsOptions, signal?: AbortSignal) => Promise<ComposioListToolkitsResponse>
  initiateConnection: (toolkit: string, callbackUrl?: string, signal?: AbortSignal) => Promise<ComposioInitiateConnectionResponse>
  disconnectAccount: (connectedAccountId: string, signal?: AbortSignal) => Promise<void>
  searchTools: (params: { query: string, toolkits?: string[] }, signal?: AbortSignal) => Promise<ComposioSearchToolsResponse>
  executeTool: (params: { toolSlug: string, arguments: Record<string, unknown> }, signal?: AbortSignal) => Promise<ComposioExecuteToolResponse>
}

export interface CloudComposioClient extends ComposioBackendAdapter {
  getStatus: (signal?: AbortSignal) => Promise<{ available: boolean }>
  getSettings: (signal?: AbortSignal) => Promise<ComposioSettingsEnvelope>
  upsertSettings: (settings: ComposioSyncedSettings, signal?: AbortSignal) => Promise<ComposioSettingsEnvelope>
}

const localSessionCreateResponseSchema = v.object({
  session_id: v.string(),
})

const localToolkitsResponseSchema = v.object({
  items: v.array(v.object({
    slug: v.string(),
    name: v.string(),
    is_no_auth: v.optional(v.boolean(), false),
    meta: v.optional(v.object({
      logo: v.optional(v.nullable(v.string())),
    })),
    connected_account: v.optional(v.nullable(v.object({
      id: v.string(),
      status: v.string(),
    }))),
  })),
  next_cursor: v.optional(v.nullable(v.string())),
  total_pages: v.optional(v.number(), 1),
})

const localLinkResponseSchema = v.object({
  connected_account_id: v.string(),
  redirect_url: v.optional(v.nullable(v.string())),
})

const localSearchResponseSchema = v.object({
  success: v.optional(v.boolean(), true),
  error: v.optional(v.nullable(v.string())),
  results: v.optional(v.array(v.object({
    primary_tool_slugs: v.optional(v.array(v.string()), []),
    related_tool_slugs: v.optional(v.array(v.string()), []),
    execution_guidance: v.optional(v.string()),
  })), []),
  tool_schemas: v.optional(v.record(v.string(), v.object({
    tool_slug: v.string(),
    toolkit: v.string(),
    description: v.optional(v.nullable(v.string())),
    input_schema: v.optional(v.nullable(v.record(v.string(), v.unknown()))),
  })), {}),
  toolkit_connection_statuses: v.optional(v.array(v.object({
    toolkit: v.string(),
    has_active_connection: v.boolean(),
    status_message: v.string(),
  })), []),
  next_steps_guidance: v.optional(v.array(v.string()), []),
})

const localExecuteResponseSchema = v.object({
  data: v.optional(v.record(v.string(), v.unknown()), {}),
  error: v.optional(v.nullable(v.string())),
  log_id: v.optional(v.string(), ''),
  result_type: v.optional(v.picklist(['completed', 'failed', 'blocked'])),
})

function composeSignal(signal: AbortSignal | undefined, timeoutMs = DEFAULT_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readErrorText(response: Response): Promise<string> {
  try {
    const data = await response.json() as { message?: string, error?: string | { message?: string } }
    if (typeof data.message === 'string' && data.message.trim())
      return data.message
    if (typeof data.error === 'string' && data.error.trim())
      return data.error
    if (typeof data.error === 'object' && data.error !== null && typeof data.error.message === 'string')
      return data.error.message
  }
  catch {
    // Fall back to HTTP status text when the error body is not JSON.
  }

  return response.statusText || `HTTP ${response.status}`
}

/**
 * Creates the AIRI Cloud Composio adapter backed by `/api/v1/composio/*`.
 *
 * Uses the signed-in user's AIRI session via Hono RPC and never handles a raw
 * server Composio API key on the client.
 */
export function createCloudComposioClient(apiClient: StageApiClient): CloudComposioClient {
  const composioApi = apiClient.api.v1.composio

  return {
    async getStatus(signal) {
      const res = await composioApi.status.$get(undefined, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as { available: boolean }
    },

    async listToolkits(options = {}, signal) {
      const query: Record<string, string> = {}
      if (options.search?.trim())
        query.search = options.search.trim()
      if (options.connectedOnly !== undefined)
        query.connectedOnly = String(options.connectedOnly)
      if (options.toolkits?.length)
        query.toolkits = options.toolkits.map(normalizeToolkitSlug).join(',')
      if (options.limit !== undefined)
        query.limit = String(options.limit)
      if (options.cursor)
        query.cursor = options.cursor

      const res = await composioApi.toolkits.$get({ query }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioListToolkitsResponse
    },

    async initiateConnection(toolkit, callbackUrl, signal) {
      const res = await composioApi.connections.$post({
        json: {
          toolkit: normalizeToolkitSlug(toolkit),
          ...(callbackUrl ? { callbackUrl } : {}),
        },
      }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioInitiateConnectionResponse
    },

    async disconnectAccount(connectedAccountId, signal) {
      const res = await composioApi.connections[':connectedAccountId'].$delete({
        param: { connectedAccountId },
      }, signal ? { init: { signal } } : undefined)
      const status: number = res.status
      if (!res.ok && status !== 404)
        throw new Error(await readErrorText(res))
    },

    async searchTools(params, signal) {
      const res = await composioApi.tools.search.$post({
        json: {
          query: params.query,
          ...(params.toolkits?.length ? { toolkits: params.toolkits.map(normalizeToolkitSlug) } : {}),
        },
      }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioSearchToolsResponse
    },

    async executeTool(params, signal) {
      const res = await composioApi.tools.execute.$post({
        json: {
          toolSlug: params.toolSlug,
          arguments: params.arguments,
        },
      }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioExecuteToolResponse
    },

    async getSettings(signal) {
      const res = await composioApi.settings.$get(undefined, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioSettingsEnvelope
    },

    async upsertSettings(settings, signal) {
      const res = await composioApi.settings.$put({
        json: settings,
      }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioSettingsEnvelope
    },
  }
}

export interface CreateLocalComposioAdapterOptions {
  apiKey: string
  userId: string
  baseUrl?: string
  fetchImpl?: typeof fetch
}

/**
 * Creates a direct client-side Composio v3.1 REST adapter for BYOK usage without AIRI login.
 *
 * Caches the created session id in memory and recreates it automatically if Composio
 * reports the session expired or missing.
 */
export function createLocalComposioAdapter(options: CreateLocalComposioAdapterOptions): ComposioBackendAdapter {
  const apiKey = options.apiKey.trim()
  const userId = options.userId.trim()
  const baseUrl = (options.baseUrl?.trim() || DEFAULT_COMPOSIO_BASE_URL).replace(/\/+$/, '')
  const fetchFn: typeof fetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))

  let cachedSessionId: string | null = null

  async function requestJson(
    path: string,
    init: { method?: string, body?: unknown, signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const response = await fetchFn(`${baseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'x-api-key': apiKey,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: composeSignal(init.signal),
    })

    if (!response.ok) {
      const message = await readErrorText(response)
      const err = Object.assign(new Error(message), { status: response.status })
      throw err
    }

    if (response.status === 204)
      return undefined

    return await response.json()
  }

  async function ensureSessionId(signal?: AbortSignal, forceCreate = false): Promise<string> {
    if (cachedSessionId && !forceCreate)
      return cachedSessionId

    const raw = await requestJson('/api/v3.1/tool_router/session', {
      method: 'POST',
      body: {
        user_id: userId,
        sandbox: { enable: false },
      },
      signal,
    })

    const parsed = v.parse(localSessionCreateResponseSchema, raw)
    cachedSessionId = parsed.session_id
    return cachedSessionId
  }

  async function withSession<T>(signal: AbortSignal | undefined, run: (sessionId: string) => Promise<T>): Promise<T> {
    const sessionId = await ensureSessionId(signal, false)
    try {
      return await run(sessionId)
    }
    catch (err) {
      const status = typeof err === 'object' && err !== null && 'status' in err
        ? (err as { status?: unknown }).status
        : undefined
      if (status !== 404 && status !== 410)
        throw err

      cachedSessionId = null
      const freshId = await ensureSessionId(signal, true)
      return await run(freshId)
    }
  }

  return {
    async listToolkits(listOptions = {}, signal) {
      return await withSession(signal, async (sessionId) => {
        const params = new URLSearchParams()
        if (listOptions.search?.trim())
          params.set('search', listOptions.search.trim())
        if (listOptions.connectedOnly !== undefined)
          params.set('is_connected', String(listOptions.connectedOnly))
        if (listOptions.toolkits?.length) {
          for (const slug of listOptions.toolkits)
            params.append('toolkits', normalizeToolkitSlug(slug))
        }
        if (listOptions.limit !== undefined)
          params.set('limit', String(listOptions.limit))
        if (listOptions.cursor)
          params.set('cursor', listOptions.cursor)

        const querySuffix = params.toString() ? `?${params.toString()}` : ''
        const raw = await requestJson(`/api/v3.1/tool_router/session/${encodeURIComponent(sessionId)}/toolkits${querySuffix}`, { signal })
        const parsed = v.parse(localToolkitsResponseSchema, raw)

        return {
          records: parsed.items.map(item => ({
            slug: normalizeToolkitSlug(item.slug),
            name: item.name,
            logo: item.meta?.logo ?? null,
            isNoAuth: item.is_no_auth,
            isConnected: item.is_no_auth || item.connected_account?.status === 'ACTIVE',
            connectedAccountId: item.connected_account?.id ?? null,
            connectionStatus: item.connected_account?.status ?? null,
          })),
          nextCursor: parsed.next_cursor ?? null,
          totalPages: parsed.total_pages,
        }
      })
    },

    async initiateConnection(toolkit, callbackUrl, signal) {
      const normalized = normalizeToolkitSlug(toolkit)
      return await withSession(signal, async (sessionId) => {
        const raw = await requestJson(`/api/v3.1/tool_router/session/${encodeURIComponent(sessionId)}/link`, {
          method: 'POST',
          body: {
            toolkit: normalized,
            ...(callbackUrl ? { callback_url: callbackUrl } : {}),
          },
          signal,
        })
        const parsed = v.parse(localLinkResponseSchema, raw)
        return {
          connectedAccountId: parsed.connected_account_id,
          redirectUrl: parsed.redirect_url ?? null,
          toolkit: normalized,
        }
      })
    },

    async disconnectAccount(connectedAccountId, signal) {
      try {
        await requestJson(`/api/v3.1/connected_accounts/${encodeURIComponent(connectedAccountId)}`, {
          method: 'DELETE',
          signal,
        })
      }
      catch (err) {
        const status = typeof err === 'object' && err !== null && 'status' in err
          ? (err as { status?: unknown }).status
          : undefined
        if (status === 404)
          return
        throw new Error(errorMessageFrom(err) ?? 'Failed to disconnect Composio account')
      }
    },

    async searchTools(params, signal) {
      return await withSession(signal, async (sessionId) => {
        const raw = await requestJson(`/api/v3.1/tool_router/session/${encodeURIComponent(sessionId)}/search`, {
          method: 'POST',
          body: {
            queries: [{ use_case: params.query }],
            ...(params.toolkits?.length ? { toolkits: params.toolkits.map(normalizeToolkitSlug) } : {}),
          },
          signal,
        })
        const parsed = v.parse(localSearchResponseSchema, raw)

        const orderedSlugs = new Set<string>()
        for (const item of parsed.results) {
          for (const slug of item.primary_tool_slugs)
            orderedSlugs.add(slug)
          for (const slug of item.related_tool_slugs)
            orderedSlugs.add(slug)
        }
        for (const slug of Object.keys(parsed.tool_schemas))
          orderedSlugs.add(slug)

        const tools: ComposioDiscoveredTool[] = []
        for (const slug of orderedSlugs) {
          const schema = parsed.tool_schemas[slug]
          if (!schema)
            continue

          tools.push({
            toolSlug: schema.tool_slug,
            toolkit: normalizeToolkitSlug(schema.toolkit),
            description: schema.description ?? null,
            inputSchema: schema.input_schema ?? null,
          })
        }

        const guidance = [
          ...parsed.next_steps_guidance,
          ...parsed.results
            .map(item => item.execution_guidance)
            .filter((value): value is string => Boolean(value)),
        ]

        return {
          success: parsed.success,
          error: parsed.error ?? null,
          tools,
          toolkitStatuses: parsed.toolkit_connection_statuses.map(item => ({
            toolkit: normalizeToolkitSlug(item.toolkit),
            hasActiveConnection: item.has_active_connection,
            statusMessage: item.status_message,
          })),
          guidance,
        }
      })
    },

    async executeTool(params, signal) {
      return await withSession(signal, async (sessionId) => {
        const raw = await requestJson(`/api/v3.1/tool_router/session/${encodeURIComponent(sessionId)}/execute`, {
          method: 'POST',
          body: {
            tool_slug: params.toolSlug,
            arguments: params.arguments,
          },
          signal,
        })
        const parsed = v.parse(localExecuteResponseSchema, raw)
        const resultType = parsed.result_type ?? (parsed.error ? 'failed' : 'completed')

        return {
          resultType,
          data: parsed.data,
          error: parsed.error ?? null,
          logId: parsed.log_id,
        }
      })
    },
  }
}
