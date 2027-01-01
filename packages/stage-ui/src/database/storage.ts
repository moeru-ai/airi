import type { IdValueRow, KeyValueRow } from '@proj-airi/stage-shared/storage'
import type { Table } from 'dexie'
import type { Driver, Storage, StorageValue } from 'unstorage'

import memoryDriver from 'unstorage/drivers/memory'

import {
  BLOB_KEY_PREFIXES,
  BLOBS_DB_NAME,
  blobsDatabase,
  getBootProfileId,
  isIndexedDbAvailable,
  profileDatabase,
  profileDatabaseName,
} from '@proj-airi/stage-shared/storage'
import { createStorage } from 'unstorage'

type ValueRow = KeyValueRow | IdValueRow
/** The tables of `profile-<id>` that hold `{ key | id, value }` records. */
type ProfileValueStore = 'sync_meta' | 'memories' | 'recipes' | 'recipe_state' | 'recipe_history' | 'recipe_locals' | 'card_calls' | 'assets_index' | 'trash'

interface ClientDbDriverOptions {
  /** The table of the mount. The getter runs on each call, so the mount follows the active profile. */
  table: () => Table<ValueRow, string>
  memoryScope: () => string
  keyField: 'key' | 'id'
  keyPrefix?: string
}

const memoryFallbackBuckets = new Map<string, Map<string, unknown>>()

function getMemoryBucket(scope: string, storeName: string): Map<string, unknown> {
  const bucketKey = `${scope}::${storeName}`
  let bucket = memoryFallbackBuckets.get(bucketKey)
  if (!bucket) {
    bucket = new Map()
    memoryFallbackBuckets.set(bucketKey, bucket)
  }
  return bucket
}

/** Clears the in-memory fallback buckets used when IndexedDB is unavailable (such as Node unit tests). */
export function clearMemoryFallbackStorage(): void {
  memoryFallbackBuckets.clear()
}

/**
 * An unstorage driver over one table of the client databases. Each record is `{ [keyField]: key, value }`.
 * Mounts that share a table, for example `local` and `outbox` in `sync_meta`, keep apart by their key prefix.
 */
function createClientDbDriver(options: ClientDbDriverOptions, storeName: string): Driver {
  const prefix = options.keyPrefix ?? ''
  const toFullKey = (key: string) => `${prefix}${key}`
  const bucket = () => getMemoryBucket(options.memoryScope(), storeName)
  /** The keys of the table that start with `keyPrefix`, in key order. An empty prefix selects every key. */
  const keysWithPrefix = async (keyPrefix: string): Promise<string[]> => {
    const table = options.table()
    const keys = keyPrefix
      ? await table.where(':id').startsWith(keyPrefix).primaryKeys()
      : await table.toCollection().primaryKeys()
    return keys.map(String)
  }

  const read = async (key: string): Promise<unknown> => {
    const fullKey = toFullKey(key)
    if (!isIndexedDbAvailable())
      return bucket().get(fullKey) ?? null
    const row = await options.table().get(fullKey)
    return row ? row.value : null
  }

  const write = async (key: string, value: unknown): Promise<void> => {
    const fullKey = toFullKey(key)
    if (!isIndexedDbAvailable()) {
      bucket().set(fullKey, value)
      return
    }
    const row: ValueRow = options.keyField === 'id' ? { id: fullKey, value } : { key: fullKey, value }
    await options.table().put(row)
  }

  return {
    name: `airi-client-db:${storeName}`,
    async hasItem(key) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable())
        return bucket().has(fullKey)
      // Counts by the primary key, so a large binary record is not read.
      return await options.table().where(':id').equals(fullKey).count() > 0
    },
    async getItem(key) {
      return await read(key) as StorageValue
    },
    async getItemRaw(key) {
      return await read(key)
    },
    async setItem(key, value) {
      await write(key, value)
    },
    async setItemRaw(key, value) {
      await write(key, value)
    },
    async removeItem(key) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable()) {
        bucket().delete(fullKey)
        return
      }
      await options.table().delete(fullKey)
    },
    async getKeys(base) {
      const filterPrefix = base ? `${prefix}${base.replace(/:+$/, '')}:` : prefix
      const allKeys = isIndexedDbAvailable()
        ? await keysWithPrefix(filterPrefix)
        : [...bucket().keys()].filter(key => key.startsWith(filterPrefix))
      return allKeys.map(key => key.slice(prefix.length))
    },
    async clear(base) {
      const filterPrefix = base ? `${prefix}${base.replace(/:+$/, '')}:` : prefix
      if (!isIndexedDbAvailable()) {
        const memory = bucket()
        for (const key of [...memory.keys()]) {
          if (key.startsWith(filterPrefix))
            memory.delete(key)
        }
        return
      }
      const table = options.table()
      if (!filterPrefix) {
        await table.clear()
        return
      }
      await table.where(':id').startsWith(filterPrefix).delete()
    },
  }
}

function mountClientStorage(target: Storage, resolveProfileId: () => string): Storage {
  const profileScope = () => profileDatabaseName(resolveProfileId())
  const profileTable = (storeName: ProfileValueStore) => () => profileDatabase(resolveProfileId())[storeName] as Table<ValueRow, string>
  const blobsTable = () => blobsDatabase().files as Table<ValueRow, string>

  // Profile-scoped structured data in `profile-<id>`.
  target.mount('local', createClientDbDriver({ table: profileTable('sync_meta'), memoryScope: profileScope, keyField: 'key', keyPrefix: 'local:' }, 'sync_meta'))
  target.mount('outbox', createClientDbDriver({ table: profileTable('sync_meta'), memoryScope: profileScope, keyField: 'key', keyPrefix: 'outbox:' }, 'sync_meta'))
  // The account cursor of the change feed and the hash of each synced chat. The cursor belongs to the account
  // that the profile binds, so it lives in the profile with the chats it describes.
  target.mount('account-sync', createClientDbDriver({ table: profileTable('sync_meta'), memoryScope: profileScope, keyField: 'key', keyPrefix: 'account-sync:' }, 'sync_meta'))
  target.mount('memory', createClientDbDriver({ table: profileTable('memories'), memoryScope: profileScope, keyField: 'id' }, 'memories'))
  target.mount('recipes', createClientDbDriver({ table: profileTable('recipes'), memoryScope: profileScope, keyField: 'id' }, 'recipes'))
  target.mount('recipe-storage', createClientDbDriver({ table: profileTable('recipe_state'), memoryScope: profileScope, keyField: 'key' }, 'recipe_state'))
  target.mount('recipe-history', createClientDbDriver({ table: profileTable('recipe_history'), memoryScope: profileScope, keyField: 'key' }, 'recipe_history'))
  target.mount('recipe-locals', createClientDbDriver({ table: profileTable('recipe_locals'), memoryScope: profileScope, keyField: 'key' }, 'recipe_locals'))
  target.mount('card-calls', createClientDbDriver({ table: profileTable('card_calls'), memoryScope: profileScope, keyField: 'key' }, 'card_calls'))
  target.mount('stickers', createClientDbDriver({ table: profileTable('assets_index'), memoryScope: profileScope, keyField: 'key', keyPrefix: 'stickers:' }, 'assets_index'))
  target.mount('trash', createClientDbDriver({ table: profileTable('trash'), memoryScope: profileScope, keyField: 'key' }, 'trash'))

  // Shared heavy binary pool in `blobs.files` (never duplicated across profiles).
  target.mount('device', createClientDbDriver({ table: blobsTable, memoryScope: () => BLOBS_DB_NAME, keyField: 'key', keyPrefix: BLOB_KEY_PREFIXES.device }, 'files'))
  target.mount('chat-assets', createClientDbDriver({ table: blobsTable, memoryScope: () => BLOBS_DB_NAME, keyField: 'key', keyPrefix: BLOB_KEY_PREFIXES.chatAssets }, 'files'))
  target.mount('stickers:images', createClientDbDriver({ table: blobsTable, memoryScope: () => BLOBS_DB_NAME, keyField: 'key', keyPrefix: BLOB_KEY_PREFIXES.stickerImages }, 'files'))

  return target
}

/**
 * Primary client storage instance routed to the active `profile-<id>` database and shared `blobs` pool.
 *
 * Do not call `clear()` on `device` or the root storage in production code: `device` holds imported models,
 * backgrounds, and motions in the shared `blobs` pool.
 */
export const storage = mountClientStorage(createStorage({ driver: memoryDriver() }), getBootProfileId)

/** Creates an isolated unstorage handle targeting one explicit profile ID. Useful for migrations and tests. */
export function createStorageForProfile(profileId: string): Storage {
  return mountClientStorage(createStorage({ driver: memoryDriver() }), () => profileId)
}

/**
 * Reads the raw value of each key that starts with `prefix`.
 *
 * Use it to list records whose IDs share a prefix in one store.
 * `getKeys(base)` cannot do this, because unstorage adds `:` to the end of the base.
 */
export async function listRawItems<T>(store: Storage, prefix: string) {
  const keys = (await store.getKeys()).filter(key => key.startsWith(prefix))
  const items = await Promise.all(keys.map(async key => ({ key, value: await store.getItemRaw<T>(key) })))
  return items.flatMap(({ key, value }) => value == null ? [] : [[key, value] as const])
}
