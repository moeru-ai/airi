import type { SyncProvider } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'
import type { EnvelopeCrypto } from '../../utils/envelope-crypto'
import type { RecordedChanges, Transaction } from './account-changes'

import { useLogger } from '@guiiai/logg'
import { createNotFoundError } from '@proj-airi/backend-shared/http'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { accountChanges } from '../../schemas/account-changes'
import { recordChanges } from './account-changes'

import * as schema from '../../schemas/providers'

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

/**
 * A committed write of an account. The event carries no content: a key never travels over the socket, so each device
 * reads the feed of its own account for the change.
 */
export interface ProviderPush {
  userId: string
  event: RecordedChanges
}

/** Returns the envelope AAD that binds one provider config ciphertext to its row. */
export function providerConfigAad(ownerId: string, instanceId: string) {
  return {
    modelName: CONFIG_MODEL_NAME,
    keyEntryId: `${ownerId}:${instanceId}`,
  }
}

export function createProviderService(db: Database, envelopeCrypto: EnvelopeCrypto) {
  const pushListeners = new Set<(push: ProviderPush) => void>()

  /** Tells the devices of the account that the feed has a change. A lost event loses no data. */
  function emitPush(ownerId: string, recorded: RecordedChanges) {
    if (recorded.cursor === recorded.fromCursor)
      return
    for (const listener of pushListeners)
      listener({ userId: ownerId, event: recorded })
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

  function toSyncProvider(row: schema.UserProviderConfig): SyncProvider {
    return {
      id: row.instanceId,
      definitionId: row.definitionId,
      // A deleted connection keeps no key on the feed.
      config: row.deletedAt ? {} : decryptConfig(row.ownerId, row.instanceId, row.config),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deletedAt: row.deletedAt?.toISOString() ?? null,
    }
  }

  return {
    /** Calls `listener` after each committed write that the change feed records. */
    onSyncPush(listener: (push: ProviderPush) => void) {
      pushListeners.add(listener)
      return () => pushListeners.delete(listener)
    },

    /**
     * The connections with these client ids in the shape of the change feed, deleted ones too.
     * The feed calls it inside its own transaction for the account of the request, so a key reaches only its owner.
     */
    async readSyncProviders(tx: Transaction, ownerId: string, ids: string[]): Promise<SyncProvider[]> {
      if (ids.length === 0)
        return []
      const rows = await tx.select()
        .from(schema.userProviderConfigs)
        .where(and(eq(schema.userProviderConfigs.ownerId, ownerId), inArray(schema.userProviderConfigs.instanceId, ids)))
      return rows.map(toSyncProvider)
    },

    /** Gives each connection from before the change feed its change row. */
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
        await recordChanges(tx, ownerId, rows.map(row => ({ category: 'provider', entityId: row.instanceId })))
    },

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
        const [row] = await tx.insert(schema.userProviderConfigs).values({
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
        return { row, recorded: await recordChanges(tx, input.ownerId, [{ category: 'provider', entityId: input.instanceId }]) }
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
        return recordChanges(tx, ownerId, [{ category: 'provider', entityId: instanceId }])
      })
      emitPush(ownerId, recorded)
      logger.withFields({ id: existing.id, instanceId, ownerId }).log('Tombstoned user provider config')
    },

    /**
     * Soft-delete every `user_provider_configs` row owned by the user.
     * Called from the user-deletion pipeline.
     *
     * Idempotent: `WHERE deletedAt IS NULL` skips already-stamped rows.
     */
    async deleteAllForUser(userId: string) {
      const now = new Date()

      const result = await db.transaction(async (tx) => {
        const rows = await tx.update(schema.userProviderConfigs)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(
            eq(schema.userProviderConfigs.ownerId, userId),
            isNull(schema.userProviderConfigs.deletedAt),
          ))
          .returning({ instanceId: schema.userProviderConfigs.instanceId })
        await recordChanges(tx, userId, rows.map(row => ({ category: 'provider', entityId: row.instanceId })))
        return rows
      })

      logger.withFields({ userId, count: result.length }).log('Provider configs soft-deleted for user')
    },
  }
}

export type ProviderService = ReturnType<typeof createProviderService>
