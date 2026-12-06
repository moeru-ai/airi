import { Composio } from '@composio/core'
import { useLogger } from '@guiiai/logg'
import { errorMessageFrom } from '@moeru/std'

const logger = useLogger('composio-adapter')

/** Keeps one Composio Tool Router session warm per user across API replicas. */
const SESSION_CACHE_TTL_SECONDS = 6 * 60 * 60
const SESSION_CACHE_KEY_PREFIX = 'composio:session:'

export interface ComposioToolkitRecord {
  slug: string
  name: string
  logo: string | null
  isNoAuth: boolean
  isConnected: boolean
  connectedAccountId: string | null
  connectionStatus: string | null
}

export interface ComposioListToolkitsInput {
  search?: string
  isConnected?: boolean
  toolkits?: string[]
  limit?: number
  cursor?: string
}

export interface ComposioListToolkitsResult {
  records: ComposioToolkitRecord[]
  nextCursor: string | null
  totalPages: number
}

export interface ComposioInitiateConnectionResult {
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

export interface ComposioSearchToolsResult {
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

export interface ComposioExecuteToolResult {
  resultType: 'completed' | 'failed' | 'blocked'
  data: Record<string, unknown>
  error: string | null
  logId: string
}

export interface ComposioClientAdapter {
  isAvailable: () => boolean
  listToolkits: (userId: string, options?: ComposioListToolkitsInput) => Promise<ComposioListToolkitsResult>
  initiateConnection: (userId: string, toolkit: string, callbackUrl?: string) => Promise<ComposioInitiateConnectionResult>
  disconnectAccount: (userId: string, connectedAccountId: string) => Promise<boolean>
  searchTools: (userId: string, params: { query: string, toolkits?: string[] }) => Promise<ComposioSearchToolsResult>
  executeTool: (userId: string, params: { toolSlug: string, arguments: Record<string, unknown> }) => Promise<ComposioExecuteToolResult>
  deleteAllForUser: (userId: string) => Promise<void>
}

export interface ComposioSessionCache {
  get: (key: string) => Promise<string | null>
  set: (key: string, value: string, mode: 'EX', ttlSeconds: number) => Promise<unknown>
  del: (key: string) => Promise<unknown>
}

export interface CreateComposioAdapterOptions {
  apiKey?: string | null
  baseURL?: string | null
  redis: ComposioSessionCache
  sdkFactory?: (config: { apiKey: string, baseURL?: string }) => Composio
}

function sessionCacheKey(userId: string): string {
  return `${SESSION_CACHE_KEY_PREFIX}${userId}`
}

function isStaleSessionError(error: unknown): boolean {
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? (error as { status?: unknown }).status
    : undefined
  if (status === 404 || status === 410)
    return true

  const message = errorMessageFrom(error)?.toLowerCase() ?? ''
  return message.includes('session') && (message.includes('not found') || message.includes('expired'))
}

/**
 * Wraps the `@composio/core` SDK behind a replica-safe per-user session boundary.
 *
 * When `apiKey` is unset, `isAvailable()` returns `false` and operational methods
 * throw so the domain layer can surface `503 COMPOSIO_DISABLED`.
 */
export function createComposioClientAdapter(options: CreateComposioAdapterOptions): ComposioClientAdapter {
  const apiKey = options.apiKey?.trim() || null
  const baseURL = options.baseURL?.trim() || undefined

  let sdk: Composio | null = null
  if (apiKey) {
    sdk = options.sdkFactory
      ? options.sdkFactory({ apiKey, baseURL })
      : new Composio({
          apiKey,
          baseURL,
          allowTracking: false,
          disableVersionCheck: true,
        })
  }

  function requireSdk(): Composio {
    if (!sdk)
      throw new Error('Composio API key is not configured')
    return sdk
  }

  async function resolveSession(userId: string, forceCreate = false) {
    const client = requireSdk()
    const cacheKey = sessionCacheKey(userId)

    if (!forceCreate) {
      try {
        const cachedSessionId = await options.redis.get(cacheKey)
        if (cachedSessionId) {
          return await client.use(cachedSessionId)
        }
      }
      catch (err) {
        logger.withError(err).withFields({ userId }).warn('Failed to restore cached Composio session; creating a fresh one')
        await options.redis.del(cacheKey).catch(() => {})
      }
    }

    const session = await client.create(userId, {
      sandbox: { enable: false },
    })

    await options.redis.set(cacheKey, session.sessionId, 'EX', SESSION_CACHE_TTL_SECONDS).catch((err) => {
      logger.withError(err).withFields({ userId }).warn('Failed to cache Composio session id in Redis')
    })

    return session
  }

  async function withUserSession<T>(userId: string, run: (session: Awaited<ReturnType<Composio['create']>>) => Promise<T>): Promise<T> {
    const session = await resolveSession(userId, false)
    try {
      return await run(session)
    }
    catch (err) {
      if (!isStaleSessionError(err))
        throw err

      await options.redis.del(sessionCacheKey(userId)).catch(() => {})
      const freshSession = await resolveSession(userId, true)
      return await run(freshSession)
    }
  }

  async function listOwnedConnectedAccountIds(userId: string): Promise<Set<string>> {
    const client = requireSdk()
    const owned = new Set<string>()
    let cursor: string | undefined

    do {
      const page = await client.connectedAccounts.list({
        userIds: [userId],
        cursor,
        limit: 100,
      })
      for (const item of page.items)
        owned.add(item.id)
      cursor = page.nextCursor ?? undefined
    } while (cursor)

    return owned
  }

  return {
    isAvailable: () => sdk !== null,

    async listToolkits(userId, listOptions = {}) {
      return await withUserSession(userId, async (session) => {
        const result = await session.toolkits({
          search: listOptions.search,
          isConnected: listOptions.isConnected,
          toolkits: listOptions.toolkits,
          limit: listOptions.limit,
          cursor: listOptions.cursor,
        })

        return {
          records: result.items.map(item => ({
            slug: item.slug.toLowerCase(),
            name: item.name,
            logo: item.logo ?? null,
            isNoAuth: item.isNoAuth,
            isConnected: item.isNoAuth || Boolean(item.connection?.isActive),
            connectedAccountId: item.connection?.connectedAccount?.id ?? null,
            connectionStatus: item.connection?.connectedAccount?.status ?? null,
          })),
          nextCursor: result.cursor ?? null,
          totalPages: result.totalPages,
        }
      })
    },

    async initiateConnection(userId, toolkit, callbackUrl) {
      return await withUserSession(userId, async (session) => {
        const request = await session.authorize(toolkit, callbackUrl ? { callbackUrl } : undefined)
        return {
          connectedAccountId: request.id,
          redirectUrl: request.redirectUrl ?? null,
          toolkit: toolkit.toLowerCase(),
        }
      })
    },

    async disconnectAccount(userId, connectedAccountId) {
      const client = requireSdk()
      const owned = await listOwnedConnectedAccountIds(userId)
      if (!owned.has(connectedAccountId))
        return false

      await client.connectedAccounts.delete(connectedAccountId)
      return true
    },

    async searchTools(userId, params) {
      return await withUserSession(userId, async (session) => {
        const response = await session.search({
          query: params.query,
          toolkits: params.toolkits,
        })

        const orderedSlugs = new Set<string>()
        for (const result of response.results) {
          for (const slug of result.primaryToolSlugs)
            orderedSlugs.add(slug)
          for (const slug of result.relatedToolSlugs)
            orderedSlugs.add(slug)
        }
        for (const slug of Object.keys(response.toolSchemas))
          orderedSlugs.add(slug)

        const tools: ComposioDiscoveredTool[] = []
        for (const slug of orderedSlugs) {
          const entry = response.toolSchemas[slug]
          if (!entry)
            continue

          tools.push({
            toolSlug: entry.toolSlug,
            toolkit: entry.toolkit.toLowerCase(),
            description: entry.description ?? null,
            inputSchema: entry.inputSchema ?? null,
          })
        }

        const guidance = [
          ...response.nextStepsGuidance,
          ...response.results
            .map(item => item.executionGuidance)
            .filter((value): value is string => Boolean(value)),
        ]

        return {
          success: response.success,
          error: response.error ?? null,
          tools,
          toolkitStatuses: response.toolkitConnectionStatuses.map(item => ({
            toolkit: item.toolkit.toLowerCase(),
            hasActiveConnection: item.hasActiveConnection,
            statusMessage: item.statusMessage,
          })),
          guidance,
        }
      })
    },

    async executeTool(userId, params) {
      return await withUserSession(userId, async (session) => {
        const result = await session.execute(params.toolSlug, params.arguments)
        return {
          resultType: result.resultType,
          data: result.data,
          error: result.error ?? null,
          logId: result.logId,
        }
      })
    },

    async deleteAllForUser(userId) {
      await options.redis.del(sessionCacheKey(userId)).catch((err) => {
        logger.withError(err).withFields({ userId }).warn('Failed to clear cached Composio session key during deletion')
      })

      if (!sdk)
        return

      const owned = await listOwnedConnectedAccountIds(userId)
      for (const connectedAccountId of owned) {
        await sdk.connectedAccounts.delete(connectedAccountId)
      }
    },
  }
}
