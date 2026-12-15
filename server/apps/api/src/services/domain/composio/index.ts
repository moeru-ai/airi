import type {
  ComposioClientAdapter,
  ComposioExecuteToolResult,
  ComposioInitiateConnectionResult,
  ComposioListToolkitsInput,
  ComposioListToolkitsResult,
  ComposioSearchToolsResult,
} from '../../adapters/composio'

import { useLogger } from '@guiiai/logg'
import { errorMessageFrom } from '@moeru/std'
import {
  createBadGatewayError,
  createNotFoundError,
  createServiceUnavailableError,
} from '@proj-airi/backend-shared/http'

const logger = useLogger('composio-service')

export interface ComposioService {
  getStatus: () => { available: boolean }
  listToolkits: (userId: string, options?: ComposioListToolkitsInput) => Promise<ComposioListToolkitsResult>
  initiateConnection: (userId: string, toolkit: string, callbackUrl?: string) => Promise<ComposioInitiateConnectionResult>
  disconnectAccount: (userId: string, connectedAccountId: string) => Promise<void>
  searchTools: (userId: string, params: { query: string, toolkits?: string[] }) => Promise<ComposioSearchToolsResult>
  executeTool: (userId: string, params: { toolSlug: string, arguments: Record<string, unknown> }) => Promise<ComposioExecuteToolResult>
  deleteAllForUser: (ownerId: string) => Promise<void>
}

/**
 * Stateless domain facade over the Composio Cloud adapter.
 *
 * Connected apps and OAuth tokens live in Composio Cloud scoped by AIRI `userId`,
 * so this service keeps no Postgres table of its own.
 */
export function createComposioService(adapter: ComposioClientAdapter): ComposioService {
  function assertAvailable() {
    if (!adapter.isAvailable()) {
      throw createServiceUnavailableError('Composio cloud integration is not configured on this server', 'COMPOSIO_DISABLED')
    }
  }

  async function runUpstream<T>(operation: string, userId: string, task: () => Promise<T>): Promise<T> {
    assertAvailable()
    try {
      return await task()
    }
    catch (err) {
      logger.withError(err).withFields({ operation, userId }).error('Composio upstream operation failed')
      throw createBadGatewayError(errorMessageFrom(err) ?? 'Composio request failed', 'COMPOSIO_UPSTREAM_ERROR')
    }
  }

  return {
    getStatus() {
      return { available: adapter.isAvailable() }
    },

    async listToolkits(userId, options) {
      return await runUpstream('listToolkits', userId, () => adapter.listToolkits(userId, options))
    },

    async initiateConnection(userId, toolkit, callbackUrl) {
      return await runUpstream('initiateConnection', userId, () => adapter.initiateConnection(userId, toolkit, callbackUrl))
    },

    async disconnectAccount(userId, connectedAccountId) {
      const deleted = await runUpstream('disconnectAccount', userId, () => adapter.disconnectAccount(userId, connectedAccountId))
      if (!deleted)
        throw createNotFoundError('Connected account not found')
    },

    async searchTools(userId, params) {
      return await runUpstream('searchTools', userId, () => adapter.searchTools(userId, params))
    },

    async executeTool(userId, params) {
      return await runUpstream('executeTool', userId, () => adapter.executeTool(userId, params))
    },

    async deleteAllForUser(ownerId) {
      await adapter.deleteAllForUser(ownerId)
      logger.withFields({ ownerId }).log('Cleaned up user Composio connections')
    },
  }
}
