import type { Database } from '../../libs/db'
import type { EnvelopeCrypto } from '../../utils/envelope-crypto'
import type { Transaction } from './account-changes'
import type { FieldSyncStore, PushedField } from './field-sync'

import { useLogger } from '@guiiai/logg'
import { errorMessageFrom } from '@moeru/std'
import { createBadRequestError, createConflictError, createNotFoundError } from '@proj-airi/backend-shared/http'
import { providerConnectionFieldKey, ProviderConnectionSchema, providerConnectionsSetting, SettingFieldKeyPartSchema } from '@proj-airi/server-sdk-shared'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import * as v from 'valibot'

import * as schema from '../../schemas/providers'

const logger = useLogger('providers')

const CONFIG_MODEL_NAME = 'user-provider-configs'

/** A write of the routes for older clients retries this often when a device changes the same connection meanwhile. */
const WRITE_ATTEMPTS = 3

const StoredConfigSchema = v.record(v.string(), v.unknown())

/** A connection in the shape of `GET /api/v1/providers`, which older clients read. */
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

/** Returns the envelope AAD that binds one `user_provider_configs` ciphertext to its row. */
export function providerConfigAad(ownerId: string, instanceId: string) {
  return {
    modelName: CONFIG_MODEL_NAME,
    keyEntryId: `${ownerId}:${instanceId}`,
  }
}

/** The config of a `user_provider_configs` row, or `undefined` when neither master key opens it. */
function openConfig(envelopeCrypto: EnvelopeCrypto, ownerId: string, row: schema.UserProviderConfig) {
  try {
    const plaintext = envelopeCrypto.decryptKey(row.config, providerConfigAad(ownerId, row.instanceId)).toString('utf8')
    const parsed = v.safeParse(StoredConfigSchema, JSON.parse(plaintext))
    return parsed.success ? parsed.output : undefined
  }
  catch {
    return undefined
  }
}

/**
 * Records the deletion of a connection that the document does not have: a field without config, removed in the same
 * transaction. The document keeps the removal row and no key. A connection that a device wrote meanwhile stays.
 *
 * @returns The publish of the writes, or `undefined` when nothing changed.
 */
async function moveDeletion(tx: Transaction, settings: FieldSyncStore, ownerId: string, id: string, definitionId: string) {
  const placeholder = v.safeParse(ProviderConnectionSchema, { id, definitionId, config: {} })
  if (!placeholder.success)
    return undefined
  try {
    return await tx.transaction(async (inner) => {
      // A field that the document has, live or removed, stays: a device wrote it after the row.
      if ((await settings.storedKeysInTransaction(inner, ownerId, providerConnectionsSetting.documentId)).has(providerConnectionFieldKey(id)))
        return undefined
      const written = await settings.pushInTransaction(inner, ownerId, providerConnectionsSetting.documentId, [connectionField(placeholder.output, 0)])
      const revision = written.document.fields.find(field => field.key === providerConnectionFieldKey(id))?.revision
      if (written.conflicts.length > 0 || revision === undefined)
        return undefined
      const removed = await settings.pushInTransaction(inner, ownerId, providerConnectionsSetting.documentId, [{ key: providerConnectionFieldKey(id), baseRevision: revision, removed: true, secret: true }])
      return () => {
        written.publish()
        removed.publish()
      }
    })
  }
  catch (error) {
    logger.withFields({ ownerId, id, error: errorMessageFrom(error) }).warn('A provider deletion did not move into the settings')
    return undefined
  }
}

/** The secret field of one connection. */
function connectionField(connection: v.InferOutput<typeof ProviderConnectionSchema>, baseRevision: number): PushedField {
  return { key: providerConnectionFieldKey(connection.id), baseRevision, value: connection, secret: true }
}

/**
 * Moves the provider connections of an account from `user_provider_configs` into the `providers` setting document.
 *
 * Each row moves once: the move marks it with `migrated_at` in the same transaction. A connection that the document
 * already has stays as it is, because a device wrote it after the row. A deleted row moves as a removal, without its
 * key. The rows stay unchanged otherwise, so a rollback to the old routes still finds them.
 *
 * The settings store calls it before each request of the account, so it must cost one indexed read when nothing waits.
 */
export async function migrateProviderConfigs(db: Database, envelopeCrypto: EnvelopeCrypto, settings: FieldSyncStore, ownerId: string) {
  const [waiting] = await db.select({ id: schema.userProviderConfigs.id })
    .from(schema.userProviderConfigs)
    .where(and(eq(schema.userProviderConfigs.ownerId, ownerId), isNull(schema.userProviderConfigs.migratedAt)))
    .limit(1)
  if (!waiting)
    return

  const outcome = await db.transaction(async (tx) => {
    // The row locks come before the locks of the settings store, the same order as the routes for older clients.
    const rows = await tx.select()
      .from(schema.userProviderConfigs)
      .where(and(eq(schema.userProviderConfigs.ownerId, ownerId), isNull(schema.userProviderConfigs.migratedAt)))
      .for('update')
    if (rows.length === 0)
      return undefined

    const publishes: Array<() => void> = []
    const unreadable: string[] = []
    let moved = 0
    let kept = 0
    for (const row of rows) {
      const id = v.safeParse(SettingFieldKeyPartSchema, row.instanceId)
      if (!id.success) {
        unreadable.push(row.id)
        continue
      }
      if (row.deletedAt) {
        // A deletion moves as a removal row, so the provider routes keep listing it for older clients.
        const removed = await moveDeletion(tx, settings, ownerId, id.output, row.definitionId)
        if (removed)
          publishes.push(removed)
        continue
      }
      const config = openConfig(envelopeCrypto, ownerId, row)
      if (!config) {
        // The row stays marked and unchanged. A later fix reads it from the table, and the account keeps working.
        unreadable.push(row.id)
        continue
      }
      // Base revision zero: a connection that a device already wrote to the document is a conflict, and it wins.
      // Each row has its own savepoint, so a row over a limit of the settings stays behind alone.
      const connection = v.safeParse(ProviderConnectionSchema, { id: id.output, definitionId: row.definitionId, config })
      if (!connection.success) {
        unreadable.push(row.id)
        continue
      }
      const field = connectionField(connection.output, 0)
      try {
        const pushed = await tx.transaction(inner => settings.pushInTransaction(inner, ownerId, providerConnectionsSetting.documentId, [field]))
        publishes.push(pushed.publish)
        if (pushed.conflicts.length > 0)
          kept += 1
        else
          moved += 1
      }
      catch (error) {
        logger.withFields({ ownerId, row: row.id, error: errorMessageFrom(error) }).warn('A provider config did not move into the settings')
        unreadable.push(row.id)
      }
    }

    // Only the locked rows. A row that an older API instance wrote meanwhile moves at the next request.
    await tx.update(schema.userProviderConfigs)
      .set({ migratedAt: new Date() })
      .where(inArray(schema.userProviderConfigs.id, rows.map(row => row.id)))
    return { publishes, moved, kept, unreadable }
  })
  if (!outcome)
    return

  for (const publish of outcome.publishes)
    publish()
  logger.withFields({ ownerId, moved: outcome.moved, kept: outcome.kept, unreadable: outcome.unreadable }).log('Moved provider configs into the settings')
}

/**
 * The routes of older clients for provider connections, over the `providers` setting document.
 *
 * Older clients read and write whole connections, and the last write wins. The setting document is the only copy, so
 * the older clients and the account sync see the same connections.
 */
export function createProviderService(db: Database, settings: FieldSyncStore) {
  function toDto(ownerId: string, row: { key: string, value: unknown, updatedAt: Date }): ProviderConfigDto | undefined {
    const instanceId = row.key.slice(providerConnectionsSetting.fieldKeyPrefix.length)
    const at = row.updatedAt.toISOString()
    if (row.value === null) {
      // A removed connection keeps no key. Older clients read the removal as a deletion.
      return { id: instanceId, instanceId, ownerId, definitionId: '', config: {}, createdAt: at, updatedAt: at, deletedAt: at }
    }
    const connection = v.safeParse(ProviderConnectionSchema, row.value)
    if (!connection.success)
      return undefined
    return { id: instanceId, instanceId, ownerId, definitionId: connection.output.definitionId, config: connection.output.config, createdAt: at, updatedAt: at, deletedAt: null }
  }

  async function readConnections(ownerId: string) {
    const rows = await settings.currentFields(ownerId, providerConnectionsSetting.documentId)
    return rows.filter(row => row.key.startsWith(providerConnectionsSetting.fieldKeyPrefix))
  }

  /** Writes one connection field with the revision that the document has, so the last write wins. */
  async function overwrite(ownerId: string, instanceId: string, change: (baseRevision: number) => PushedField) {
    const key = providerConnectionFieldKey(instanceId)
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const current = (await readConnections(ownerId)).find(row => row.key === key)
      const baseRevision = current && current.value !== null ? current.revision : 0
      const result = await settings.push(ownerId, providerConnectionsSetting.documentId, [change(baseRevision)])
      if (!result.conflicts.includes(key))
        return { current, result }
    }
    throw createConflictError('Another device changed the connection')
  }

  return {
    async listAll(ownerId: string): Promise<ProviderConfigDto[]> {
      return (await readConnections(ownerId)).flatMap(row => toDto(ownerId, row) ?? [])
    },

    async upsert(input: UpsertProviderConfigInput): Promise<ProviderConfigDto> {
      const parsed = v.safeParse(SettingFieldKeyPartSchema, input.instanceId)
      if (!parsed.success)
        throw createBadRequestError('Invalid provider id', 'INVALID_REQUEST', parsed.issues)
      const id = parsed.output
      const connection = v.safeParse(ProviderConnectionSchema, { id, definitionId: input.definitionId, config: input.config })
      if (!connection.success)
        throw createBadRequestError('Invalid provider config', 'INVALID_REQUEST', connection.issues)
      await overwrite(input.ownerId, id, baseRevision => connectionField(connection.output, baseRevision))
      const stored = (await readConnections(input.ownerId)).find(row => row.key === providerConnectionFieldKey(id))
      logger.withFields({ instanceId: id, ownerId: input.ownerId, definitionId: input.definitionId }).log('Upserted user provider config')
      return toDto(input.ownerId, stored ?? { key: providerConnectionFieldKey(id), value: connection.output, updatedAt: new Date() })!
    },

    async tombstone(instanceId: string, ownerId: string): Promise<void> {
      const id = v.safeParse(SettingFieldKeyPartSchema, instanceId)
      if (!id.success)
        throw createNotFoundError()
      const key = providerConnectionFieldKey(id.output)
      const existing = (await readConnections(ownerId)).find(row => row.key === key)
      if (!existing)
        throw createNotFoundError()
      if (existing.value === null)
        return
      await overwrite(ownerId, id.output, baseRevision => ({ key, baseRevision, removed: true, secret: true }))
      logger.withFields({ instanceId: id.output, ownerId }).log('Tombstoned user provider config')
    },

    /**
     * Soft-delete every `user_provider_configs` row owned by the user.
     * Called from the user-deletion pipeline. The settings store removes the connections of the setting document.
     *
     * Idempotent: `WHERE deletedAt IS NULL` skips already-stamped rows.
     */
    async deleteAllForUser(userId: string) {
      const now = new Date()
      const rows = await db.update(schema.userProviderConfigs)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(
          eq(schema.userProviderConfigs.ownerId, userId),
          isNull(schema.userProviderConfigs.deletedAt),
        ))
        .returning({ instanceId: schema.userProviderConfigs.instanceId })

      logger.withFields({ userId, count: rows.length }).log('Provider configs soft-deleted for user')
    },
  }
}

export type ProviderService = ReturnType<typeof createProviderService>
