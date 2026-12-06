import type { InferOutput } from 'valibot'

import type { Database } from '../../../libs/db'
import type { EnvelopeCrypto } from '../../../utils/envelope-crypto'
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
import { and, eq, isNull } from 'drizzle-orm'
import { array, boolean, object, optional, parse, picklist, record, string } from 'valibot'

import * as schema from '../../../schemas/composio'

const logger = useLogger('composio-service')

const SETTINGS_MODEL_NAME = 'user-composio-settings'

export const ComposioSyncedSettingsSchema = object({
  enabled: boolean(),
  preferredSource: picklist(['cloud', 'local']),
  toolkitSourceOverrides: record(string(), picklist(['cloud', 'local'])),
  disabledToolkits: array(string()),
  localApiKey: optional(string()),
  localBaseUrl: optional(string()),
  localUserId: optional(string()),
})

export type ComposioSyncedSettings = InferOutput<typeof ComposioSyncedSettingsSchema>

export interface ComposioSettingsDto {
  settings: ComposioSyncedSettings | null
  updatedAt: string | null
}

/** Returns the envelope AAD that binds one user's Composio settings ciphertext to their row. */
export function composioSettingsAad(ownerId: string) {
  return {
    modelName: SETTINGS_MODEL_NAME,
    keyEntryId: ownerId,
  }
}

export interface ComposioService {
  getStatus: () => { available: boolean }
  listToolkits: (userId: string, options?: ComposioListToolkitsInput) => Promise<ComposioListToolkitsResult>
  initiateConnection: (userId: string, toolkit: string, callbackUrl?: string) => Promise<ComposioInitiateConnectionResult>
  disconnectAccount: (userId: string, connectedAccountId: string) => Promise<void>
  searchTools: (userId: string, params: { query: string, toolkits?: string[] }) => Promise<ComposioSearchToolsResult>
  executeTool: (userId: string, params: { toolSlug: string, arguments: Record<string, unknown> }) => Promise<ComposioExecuteToolResult>
  getSettings: (ownerId: string) => Promise<ComposioSettingsDto>
  upsertSettings: (ownerId: string, settings: ComposioSyncedSettings) => Promise<ComposioSettingsDto>
  deleteAllForUser: (ownerId: string) => Promise<void>
}

export function createComposioService(
  db: Database,
  envelopeCrypto: EnvelopeCrypto,
  adapter: ComposioClientAdapter,
): ComposioService {
  function assertAvailable() {
    if (!adapter.isAvailable()) {
      throw createServiceUnavailableError('Composio cloud integration is not configured on this server', 'COMPOSIO_DISABLED')
    }
  }

  function encryptSettings(ownerId: string, settings: ComposioSyncedSettings): string {
    return envelopeCrypto.encryptKey(JSON.stringify(settings), composioSettingsAad(ownerId))
  }

  function decryptSettings(ownerId: string, ciphertext: string): ComposioSyncedSettings {
    const plaintext = envelopeCrypto.decryptKey(ciphertext, composioSettingsAad(ownerId)).toString('utf8')
    return parse(ComposioSyncedSettingsSchema, JSON.parse(plaintext))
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

    async getSettings(ownerId) {
      const row = await db.query.userComposioSettings.findFirst({
        where: and(
          eq(schema.userComposioSettings.ownerId, ownerId),
          isNull(schema.userComposioSettings.deletedAt),
        ),
      })

      if (!row)
        return { settings: null, updatedAt: null }

      return {
        settings: decryptSettings(ownerId, row.config),
        updatedAt: row.updatedAt.toISOString(),
      }
    },

    async upsertSettings(ownerId, settings) {
      const now = new Date()
      const ciphertext = encryptSettings(ownerId, settings)

      const [row] = await db.insert(schema.userComposioSettings).values({
        ownerId,
        config: ciphertext,
        createdAt: now,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: [schema.userComposioSettings.ownerId],
        set: {
          config: ciphertext,
          updatedAt: now,
          deletedAt: null,
        },
      }).returning()

      return {
        settings,
        updatedAt: row.updatedAt.toISOString(),
      }
    },

    async deleteAllForUser(ownerId) {
      const now = new Date()
      await db.update(schema.userComposioSettings)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(
          eq(schema.userComposioSettings.ownerId, ownerId),
          isNull(schema.userComposioSettings.deletedAt),
        ))

      await adapter.deleteAllForUser(ownerId)
      logger.withFields({ ownerId }).log('Cleaned up user Composio settings and connections')
    },
  }
}
