import type { StageApiClient } from '../composables/api'

export interface ComposioToolkitRecord {
  slug: string
  name: string
  logo: string | null
  isNoAuth: boolean
  isConnected: boolean
  connectedAccountId: string | null
  connectionStatus: string | null
}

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
  description: string
  inputSchema: Record<string, unknown>
}

export interface ComposioToolkitConnectionStatus {
  toolkit: string
  hasActiveConnection: boolean
  statusMessage: string
}

export interface ComposioSearchToolsResponse {
  success: boolean
  error: string | null
  tools: ComposioDiscoveredTool[]
  toolkitStatuses: ComposioToolkitConnectionStatus[]
  guidance: string[]
}

export interface ComposioExecuteToolResponse {
  resultType: 'completed' | 'error'
  data: Record<string, unknown>
  error: string | null
  logId: string | null
}

export interface CloudComposioClient {
  getStatus: (signal?: AbortSignal) => Promise<{ available: boolean }>
  listToolkits: (options?: ComposioListToolkitsOptions, signal?: AbortSignal) => Promise<ComposioListToolkitsResponse>
  initiateConnection: (toolkit: string, callbackUrl?: string, signal?: AbortSignal) => Promise<ComposioInitiateConnectionResponse>
  disconnectAccount: (connectedAccountId: string, signal?: AbortSignal) => Promise<void>
  searchTools: (params: { query: string, toolkits?: string[] }, signal?: AbortSignal) => Promise<ComposioSearchToolsResponse>
  executeTool: (params: { toolSlug: string, arguments: Record<string, unknown> }, signal?: AbortSignal) => Promise<ComposioExecuteToolResponse>
}

export function normalizeToolkitSlug(slug: string): string {
  return slug.trim().toLowerCase()
}

async function readErrorText(response: Response): Promise<string> {
  try {
    const text = await response.text()
    if (!text)
      return response.statusText || `HTTP ${response.status}`
    try {
      const parsed = JSON.parse(text) as { message?: unknown, error?: unknown }
      if (typeof parsed.message === 'string' && parsed.message.trim())
        return parsed.message.trim()
      if (typeof parsed.error === 'string' && parsed.error.trim())
        return parsed.error.trim()
    }
    catch {
      // Plain text error body.
    }
    return text.slice(0, 300)
  }
  catch {
    return response.statusText || `HTTP ${response.status}`
  }
}

/**
 * Creates the AIRI Cloud Composio client backed by `/api/v1/composio/*`.
 *
 * Uses the signed-in user's AIRI session via Hono RPC so the server holds the
 * Composio API key and scopes all connected accounts to the caller's user id.
 */
export function createCloudComposioClient(apiClient: StageApiClient): CloudComposioClient {
  return {
    async getStatus(signal) {
      const res = await apiClient.api.v1.composio.status.$get(undefined, signal ? { init: { signal } } : undefined)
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

      const res = await apiClient.api.v1.composio.toolkits.$get({ query }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioListToolkitsResponse
    },

    async initiateConnection(toolkit, callbackUrl, signal) {
      const res = await apiClient.api.v1.composio.connections.$post({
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
      const res = await apiClient.api.v1.composio.connections[':connectedAccountId'].$delete({
        param: { connectedAccountId },
      }, signal ? { init: { signal } } : undefined)
      // Hono RPC types $delete success as 204, while thrown NotFound errors still arrive as 404 at runtime.
      if (!res.ok && Number(res.status) !== 404)
        throw new Error(await readErrorText(res))
    },

    async searchTools(params, signal) {
      const res = await apiClient.api.v1.composio.tools.search.$post({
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
      const res = await apiClient.api.v1.composio.tools.execute.$post({
        json: {
          toolSlug: params.toolSlug,
          arguments: params.arguments,
        },
      }, signal ? { init: { signal } } : undefined)
      if (!res.ok)
        throw new Error(await readErrorText(res))
      return await res.json() as ComposioExecuteToolResponse
    },
  }
}
