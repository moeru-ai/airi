import type { SyncChangesEvent, SyncProvider } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'
import type { EnvelopeCrypto } from '../../utils/envelope-crypto'
import type { RecordedChanges } from './account-changes'

import { useLogger } from '@guiiai/logg'
import { createNotFoundError } from '@proj-airi/backend-shared/http'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { accountChanges } from '../../schemas/account-changes'
import { recordChanges } from './account-changes'

import * as schema from '../../schemas/providers'

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

const logger = useLogger('providers')

const CONFIG_MODEL_NAME = 'user-provider-configs'

interface ProviderConfigDto {
  id: string
  instanceId: string
  ownerId: string
  definitionId: string
  config: Record<string, unknown>
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}

interface UpsertProviderConfigInput {
  instanceId: string
  ownerId: string
  definitionId: string
  config: Record<string, unknown>
}

/** Returns the envelope AAD that binds one provider config ciphertext to its row. */
export function providerConfigAad(ownerId: string, instanceId: string) {
  return {
    modelName: CONFIG_MODEL_NAME,
    keyEntryId: `${ownerId}:${instanceId}`,
  }
}

/** What a committed provider write sends to the devices of the account. It never carries the config. */
export interface ProviderSyncPush {
  userId: string
  event: Pick<SyncChangesEvent, 'fromCursor' | 'cursor'>
}

export function createProviderService(db: Database, envelopeCrypto: EnvelopeCrypto) {
  const pushListeners = new Set<(push: ProviderSyncPush) => void>()

  /** Sends the cursors of a committed write. The config holds API keys, so a device reads it from the feed. */
  function emitPush(ownerId: string, recorded: RecordedChanges) {
    if (recorded.cursor === recorded.fromCursor)
      return
    for (const listener of pushListeners)
      listener({ userId: ownerId, event: { fromCursor: recorded.fromCursor, cursor: recorded.cursor } })
  }

  function recordProviderChange(tx: Transaction, ownerId: string, instanceId: string) {
    return recordChanges(tx, ownerId, [{ category: 'provider', entityId: instanceId }])
  }

  function toSyncProvider(row: schema.UserProviderConfig): SyncProvider {
    return {
      id: row.instanceId,
      definitionId: row.definitionId,
      // A deleted connection keeps no content in the feed.
      config: row.deletedAt ? {} : decryptConfig(row.ownerId, row.instanceId, row.config),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    }
  }

  function encryptConfig(ownerId: string, instanceId: string, config: Record<string, unknown>): string {
    return envelopeCrypto.encryptKey(JSON.stringify(config), providerConfigAad(ownerId, instanceId))
  }

  function decryptConfig(ownerId: string, instanceId: string, ciphertext: string): Record<string, unknown> {
    const plaintext = envelopeCrypto.decryptKey(ciphertext, providerConfigAad(ownerId, instanceId)).toString('utf8')
    return JSON.parse(plaintext) as Record<string, unknown>
  }

  function toDto(row: schema.UserProviderConfig): ProviderConfigDto {
    return {
      id: row.id,
      instanceId: row.instanceId,
      ownerId: row.ownerId,
      definitionId: row.definitionId,
      config: decryptConfig(row.ownerId, row.instanceId, row.config),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    }
  }

  async function findOwnedRow(instanceId: string, ownerId: string) {
    return db.query.userProviderConfigs.findFirst({
      where: and(
        eq(schema.userProviderConfigs.ownerId, ownerId),
        eq(schema.userProviderConfigs.instanceId, instanceId),
      ),
    })
  }

  return {
    async listAll(ownerId: string): Promise<ProviderConfigDto[]> {
      const rows = await db.query.userProviderConfigs.findMany({
        where: eq(schema.userProviderConfigs.ownerId, ownerId),
      })
      return rows.map(row => toDto(row))
    },

    async upsert(input: UpsertProviderConfigInput): Promise<ProviderConfigDto> {
      const now = new Date()
      const ciphertext = encryptConfig(input.ownerId, input.instanceId, input.config)
      const { row, recorded } = await db.transaction(async (tx) => {
        const [stored] = await tx.insert(schema.userProviderConfigs).values({
          ownerId: input.ownerId,
          instanceId: input.instanceId,
          definitionId: input.definitionId,
          config: ciphertext,
          createdAt: now,
          updatedAt: now,
        }).onConflictDoUpdate({
          target: [schema.userProviderConfigs.ownerId, schema.userProviderConfigs.instanceId],
          set: {
            definitionId: input.definitionId,
            config: ciphertext,
            updatedAt: now,
            deletedAt: null,
          },
        }).returning()
        return { row: stored, recorded: await recordProviderChange(tx, input.ownerId, input.instanceId) }
      })
      emitPush(input.ownerId, recorded)
      logger.withFields({ id: row.id, instanceId: row.instanceId, ownerId: input.ownerId, definitionId: input.definitionId }).log('Upserted user provider config')
      return toDto(row)
    },

    async tombstone(instanceId: string, ownerId: string): Promise<void> {
      const existing = await findOwnedRow(instanceId, ownerId)
      if (!existing)
        throw createNotFoundError()

      const now = new Date()
      const recorded = await db.transaction(async (tx) => {
        await tx.update(schema.userProviderConfigs)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(
            eq(schema.userProviderConfigs.id, existing.id),
            eq(schema.userProviderConfigs.ownerId, ownerId),
          ))
        return recordProviderChange(tx, ownerId, instanceId)
      })
      emitPush(ownerId, recorded)
      logger.withFields({ id: existing.id, instanceId, ownerId }).log('Tombstoned user provider config')
    },

    /** Calls `listener` after each committed write. The event has the cursors and no config. */
    onSyncPush(listener: (push: ProviderSyncPush) => void) {
      pushListeners.add(listener)
      return () => pushListeners.delete(listener)
    },

    /** The connections with these instance ids, for the feed of the owning account. */
    async readSyncDocuments(tx: Transaction, ownerId: string, instanceIds: string[]): Promise<SyncProvider[]> {
      if (instanceIds.length === 0)
        return []
      const rows = await tx.select().from(schema.userProviderConfigs)
        .where(and(eq(schema.userProviderConfigs.ownerId, ownerId), inArray(schema.userProviderConfigs.instanceId, instanceIds)))
      return rows.map(toSyncProvider)
    },

    /** Gives each connection of the account without a change row one, so a device that reads from zero gets each. */
    async backfillChanges(tx: Transaction, ownerId: string) {
      const rows = await tx.select({ instanceId: schema.userProviderConfigs.instanceId })
        .from(schema.userProviderConfigs)
        .leftJoin(accountChanges, and(
          eq(accountChanges.ownerId, schema.userProviderConfigs.ownerId),
          eq(accountChanges.category, 'provider'),
          eq(accountChanges.entityId, schema.userProviderConfigs.instanceId),
        ))
        .where(and(eq(schema.userProviderConfigs.ownerId, ownerId), isNull(accountChanges.seq)))
      if (rows.length > 0)
        await recordChanges(tx, ownerId, rows.map(row => ({ category: 'provider' as const, entityId: row.instanceId })))
    },

    /**
     * Soft-delete every `user_provider_configs` row owned by the user.
     * Called from the user-deletion pipeline.
     *
     * Idempotent: `WHERE deletedAt IS NULL` skips already-stamped rows.
     */
    async deleteAllForUser(userId: string) {
      const now = new Date()

      const result = await db.update(schema.userProviderConfigs)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(
          eq(schema.userProviderConfigs.ownerId, userId),
          isNull(schema.userProviderConfigs.deletedAt),
        ))
        .returning({ id: schema.userProviderConfigs.id })

      logger.withFields({ userId, count: result.length }).log('Provider configs soft-deleted for user')
    },
  }
}

export type ProviderService = ReturnType<typeof createProviderService>
