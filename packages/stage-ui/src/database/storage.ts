import type { Driver, Storage, StorageValue } from 'unstorage'

import memoryDriver from 'unstorage/drivers/memory'

import {
  BLOBS_DB_NAME,
  BLOBS_STORES,
  getBootProfileId,
  idbClear,
  idbDelete,
  idbGet,
  idbGetAllKeys,
  idbPut,
  isIndexedDbAvailable,
  openBlobsDatabase,
  openProfileDatabase,
  PROFILE_STORES,
  profileDatabaseName,
} from '@proj-airi/stage-shared/storage'
import { createStorage } from 'unstorage'

interface ClientDbDriverOptions {
  openDb: () => Promise<IDBDatabase>
  memoryScope: () => string
  storeName: string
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

function createClientDbDriver(options: ClientDbDriverOptions): Driver {
  const prefix = options.keyPrefix ?? ''

  const toFullKey = (key: string) => `${prefix}${key}`

  return {
    name: `airi-client-db:${options.storeName}`,
    async hasItem(key) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable())
        return getMemoryBucket(options.memoryScope(), options.storeName).has(fullKey)
      const db = await options.openDb()
      const row = await idbGet<Record<string, unknown>>(db, options.storeName, fullKey)
      return row !== undefined
    },
    async getItem(key) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable()) {
        const value = getMemoryBucket(options.memoryScope(), options.storeName).get(fullKey)
        return (value ?? null) as StorageValue
      }
      const db = await options.openDb()
      const row = await idbGet<{ value: unknown }>(db, options.storeName, fullKey)
      return (row ? row.value : null) as StorageValue
    },
    async getItemRaw(key) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable()) {
        const value = getMemoryBucket(options.memoryScope(), options.storeName).get(fullKey)
        return value ?? null
      }
      const db = await options.openDb()
      const row = await idbGet<{ value: unknown }>(db, options.storeName, fullKey)
      return row ? row.value : null
    },
    async setItem(key, value) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable()) {
        getMemoryBucket(options.memoryScope(), options.storeName).set(fullKey, value)
        return
      }
      const db = await options.openDb()
      await idbPut(db, options.storeName, { [options.keyField]: fullKey, value })
    },
    async setItemRaw(key, value) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable()) {
        getMemoryBucket(options.memoryScope(), options.storeName).set(fullKey, value)
        return
      }
      const db = await options.openDb()
      await idbPut(db, options.storeName, { [options.keyField]: fullKey, value })
    },
    async removeItem(key) {
      const fullKey = toFullKey(key)
      if (!isIndexedDbAvailable()) {
        getMemoryBucket(options.memoryScope(), options.storeName).delete(fullKey)
        return
      }
      const db = await options.openDb()
      await idbDelete(db, options.storeName, fullKey)
    },
    async getKeys(base) {
      const filterPrefix = base ? `${prefix}${base.replace(/:+$/, '')}:` : prefix
      let allKeys: string[]
      if (!isIndexedDbAvailable()) {
        allKeys = [...getMemoryBucket(options.memoryScope(), options.storeName).keys()]
      }
      else {
        const db = await options.openDb()
        allKeys = (await idbGetAllKeys(db, options.storeName)).map(String)
      }
      return allKeys
        .filter(key => key.startsWith(filterPrefix))
        .map(key => key.slice(prefix.length))
    },
    async clear(base) {
      const filterPrefix = base ? `${prefix}${base.replace(/:+$/, '')}:` : prefix
      if (!isIndexedDbAvailable()) {
        const bucket = getMemoryBucket(options.memoryScope(), options.storeName)
        if (!filterPrefix) {
          bucket.clear()
          return
        }
        for (const key of [...bucket.keys()]) {
          if (key.startsWith(filterPrefix))
            bucket.delete(key)
        }
        return
      }
      const db = await options.openDb()
      if (!filterPrefix) {
        await idbClear(db, options.storeName)
        return
      }
      const keys = (await idbGetAllKeys(db, options.storeName))
        .map(String)
        .filter(key => key.startsWith(filterPrefix))
      await Promise.all(keys.map(key => idbDelete(db, options.storeName, key)))
    },
  }
}

function mountClientStorage(target: Storage, resolveProfileId: () => string): Storage {
  const openActiveProfileDb = () => openProfileDatabase(resolveProfileId())
  const profileScope = () => profileDatabaseName(resolveProfileId())

  // Profile-scoped structured data in `profile-<id>`.
  target.mount('local', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.syncMeta,
    keyField: 'key',
    keyPrefix: 'local:',
  }))
  target.mount('outbox', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.syncMeta,
    keyField: 'key',
    keyPrefix: 'outbox:',
  }))
  target.mount('memory', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.memories,
    keyField: 'id',
  }))
  target.mount('recipes', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.recipes,
    keyField: 'id',
  }))
  target.mount('recipe-storage', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.recipeState,
    keyField: 'key',
  }))
  target.mount('stickers', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.assetsIndex,
    keyField: 'key',
    keyPrefix: 'stickers:',
  }))
  target.mount('trash', createClientDbDriver({
    openDb: openActiveProfileDb,
    memoryScope: profileScope,
    storeName: PROFILE_STORES.trash,
    keyField: 'key',
  }))

  // Shared heavy binary pool in `blobs.files` (never duplicated across profiles).
  target.mount('device', createClientDbDriver({
    openDb: openBlobsDatabase,
    memoryScope: () => BLOBS_DB_NAME,
    storeName: BLOBS_STORES.files,
    keyField: 'key',
    keyPrefix: 'device:',
  }))
  target.mount('chat-assets', createClientDbDriver({
    openDb: openBlobsDatabase,
    memoryScope: () => BLOBS_DB_NAME,
    storeName: BLOBS_STORES.files,
    keyField: 'key',
    keyPrefix: 'chat-assets:',
  }))
  target.mount('stickers:images', createClientDbDriver({
    openDb: openBlobsDatabase,
    memoryScope: () => BLOBS_DB_NAME,
    storeName: BLOBS_STORES.files,
    keyField: 'key',
    keyPrefix: 'stickers-images:',
  }))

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
