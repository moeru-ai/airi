const PROFILE_ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
const PROFILE_ID_LENGTH = 12

/** Schema version for the unified 3-database client layout (`profile-<id>`, `device`, `blobs`). */
export const CLIENT_STORAGE_SCHEMA_VERSION = 1

export const DEVICE_DB_NAME = 'device'
export const BLOBS_DB_NAME = 'blobs'

export const DEVICE_STORES = {
  profiles: 'profiles',
  deviceSettings: 'device_settings',
} as const

export const BLOBS_STORES = {
  files: 'files',
} as const

export const PROFILE_STORES = {
  settings: 'settings',
  characters: 'characters',
  chats: 'chats',
  messages: 'messages',
  memories: 'memories',
  recipes: 'recipes',
  recipeState: 'recipe_state',
  toolCards: 'tool_cards',
  assetsIndex: 'assets_index',
  trash: 'trash',
  syncMeta: 'sync_meta',
} as const

export type ProfileStoreName = typeof PROFILE_STORES[keyof typeof PROFILE_STORES]

/**
 * Generates a 12-character lowercase alphanumeric profile ID using unbiased rejection sampling.
 *
 * @example
 * generateProfileId()
 * // => 'k7x9m2q4p8n1'
 */
export function generateProfileId(): string {
  const alphabetLength = PROFILE_ID_ALPHABET.length
  // Largest multiple of 36 below 256 is 252, eliminating modulo bias.
  const maxValidByte = Math.floor(256 / alphabetLength) * alphabetLength
  const chars: string[] = []
  const randomBytes = new Uint8Array(PROFILE_ID_LENGTH * 2)

  while (chars.length < PROFILE_ID_LENGTH) {
    globalThis.crypto.getRandomValues(randomBytes)
    for (let index = 0; index < randomBytes.length && chars.length < PROFILE_ID_LENGTH; index++) {
      const byte = randomBytes[index]
      if (byte < maxValidByte)
        chars.push(PROFILE_ID_ALPHABET[byte % alphabetLength])
    }
  }

  return chars.join('')
}

/**
 * Returns the IndexedDB database name for one profile.
 *
 * @example
 * profileDatabaseName('k7x9m2q4p8n1')
 * // => 'profile-k7x9m2q4p8n1'
 */
export function profileDatabaseName(profileId: string): string {
  return `profile-${profileId}`
}

export function isIndexedDbAvailable(): boolean {
  return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null
}

const openDatabases = new Map<string, Promise<IDBDatabase>>()

function openDatabase(
  name: string,
  version: number,
  upgrade: (db: IDBDatabase, tx: IDBTransaction | null) => void,
): Promise<IDBDatabase> {
  if (!isIndexedDbAvailable())
    return Promise.reject(new Error(`IndexedDB is unavailable when opening "${name}"`))

  const cached = openDatabases.get(name)
  if (cached)
    return cached

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(name, version)
    request.onupgradeneeded = () => {
      upgrade(request.result, request.transaction)
    }
    request.onerror = () => {
      openDatabases.delete(name)
      reject(request.error ?? new Error(`Failed to open IndexedDB "${name}"`))
    }
    request.onblocked = () => {
      openDatabases.delete(name)
      reject(new Error(`Opening IndexedDB "${name}" was blocked by another connection`))
    }
    request.onsuccess = () => {
      const db = request.result
      // Close proactively when another tab upgrades or deletes this database so deleteDatabase never deadlocks.
      db.onversionchange = () => {
        db.close()
        if (openDatabases.get(name) === opening)
          openDatabases.delete(name)
      }
      db.onclose = () => {
        if (openDatabases.get(name) === opening)
          openDatabases.delete(name)
      }
      resolve(db)
    }
  })

  openDatabases.set(name, opening)
  return opening
}

function ensureStore(
  db: IDBDatabase,
  tx: IDBTransaction | null,
  name: string,
  keyPath?: string,
  indexes: Array<{ name: string, keyPath: string | string[], unique?: boolean }> = [],
): IDBObjectStore {
  const store = db.objectStoreNames.contains(name)
    ? tx?.objectStore(name)
    : db.createObjectStore(name, keyPath ? { keyPath } : undefined)

  if (!store)
    throw new Error(`Failed to create or access object store "${name}"`)

  for (const index of indexes) {
    if (!store.indexNames.contains(index.name))
      store.createIndex(index.name, index.keyPath, { unique: index.unique ?? false })
  }

  return store
}

function upgradeDeviceDatabase(db: IDBDatabase, tx: IDBTransaction | null): void {
  ensureStore(db, tx, DEVICE_STORES.profiles, 'id', [
    { name: 'boundAccountId', keyPath: 'boundAccountId' },
  ])
  ensureStore(db, tx, DEVICE_STORES.deviceSettings, 'key', [
    { name: 'namespace', keyPath: 'namespace' },
  ])
}

function upgradeBlobsDatabase(db: IDBDatabase, tx: IDBTransaction | null): void {
  ensureStore(db, tx, BLOBS_STORES.files, 'key')
}

function upgradeProfileDatabase(db: IDBDatabase, tx: IDBTransaction | null): void {
  ensureStore(db, tx, PROFILE_STORES.settings, 'key', [
    { name: 'namespace', keyPath: 'namespace' },
    { name: 'syncGroup', keyPath: 'syncGroup' },
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.characters, 'id', [
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.chats, 'id', [
    { name: 'characterId', keyPath: 'characterId' },
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.messages, 'id', [
    { name: 'sessionId', keyPath: 'sessionId' },
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.memories, 'id', [
    { name: 'persona', keyPath: 'persona' },
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.recipes, 'id', [
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.recipeState, 'key', [
    { name: 'dirty', keyPath: 'dirty' },
  ])
  ensureStore(db, tx, PROFILE_STORES.toolCards, 'key', [
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.assetsIndex, 'key', [
    { name: 'kind', keyPath: 'kind' },
    { name: 'dirty', keyPath: 'dirty' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.trash, 'key', [
    { name: 'kind', keyPath: 'kind' },
    { name: 'deletedAt', keyPath: 'deletedAt' },
  ])
  ensureStore(db, tx, PROFILE_STORES.syncMeta, 'key')
}

export function openDeviceDatabase(): Promise<IDBDatabase> {
  return openDatabase(DEVICE_DB_NAME, CLIENT_STORAGE_SCHEMA_VERSION, upgradeDeviceDatabase)
}

export function openBlobsDatabase(): Promise<IDBDatabase> {
  return openDatabase(BLOBS_DB_NAME, CLIENT_STORAGE_SCHEMA_VERSION, upgradeBlobsDatabase)
}

export function openProfileDatabase(profileId: string): Promise<IDBDatabase> {
  return openDatabase(profileDatabaseName(profileId), CLIENT_STORAGE_SCHEMA_VERSION, upgradeProfileDatabase)
}

export async function closeClientDatabase(name: string): Promise<void> {
  const pending = openDatabases.get(name)
  if (!pending)
    return
  openDatabases.delete(name)
  try {
    const db = await pending
    db.close()
  }
  catch {}
}

export async function closeAllClientDatabases(): Promise<void> {
  const names = [...openDatabases.keys()]
  await Promise.all(names.map(closeClientDatabase))
}

export async function deleteIndexedDatabaseByName(name: string): Promise<void> {
  if (!isIndexedDbAvailable())
    return

  await closeClientDatabase(name)
  await new Promise<void>((resolve) => {
    try {
      const request = globalThis.indexedDB.deleteDatabase(name)
      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
      request.onblocked = () => resolve()
    }
    catch {
      resolve()
    }
  })
}

export async function deleteProfileDatabase(profileId: string): Promise<void> {
  await deleteIndexedDatabaseByName(profileDatabaseName(profileId))
}

export function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

export function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

export async function idbGet<T>(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<T | undefined> {
  const tx = db.transaction(storeName, 'readonly')
  return await idbRequest(tx.objectStore(storeName).get(key) as IDBRequest<T | undefined>)
}

/** The key of a record when the store holds it, without reading its value. Use it to check a large record. */
export async function idbGetKey(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<IDBValidKey | undefined> {
  const tx = db.transaction(storeName, 'readonly')
  return await idbRequest(tx.objectStore(storeName).getKey(key))
}

export async function idbGetAll<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  const tx = db.transaction(storeName, 'readonly')
  return await idbRequest(tx.objectStore(storeName).getAll() as IDBRequest<T[]>)
}

export async function idbGetAllByIndex<T>(
  db: IDBDatabase,
  storeName: string,
  indexName: string,
  query: IDBValidKey | IDBKeyRange,
): Promise<T[]> {
  const tx = db.transaction(storeName, 'readonly')
  return await idbRequest(tx.objectStore(storeName).index(indexName).getAll(query) as IDBRequest<T[]>)
}

export async function idbGetAllKeys(db: IDBDatabase, storeName: string): Promise<IDBValidKey[]> {
  const tx = db.transaction(storeName, 'readonly')
  return await idbRequest(tx.objectStore(storeName).getAllKeys())
}

export async function idbPut<T>(db: IDBDatabase, storeName: string, value: T, key?: IDBValidKey): Promise<void> {
  const tx = db.transaction(storeName, 'readwrite')
  if (key !== undefined)
    tx.objectStore(storeName).put(value, key)
  else
    tx.objectStore(storeName).put(value)
  await idbTransactionDone(tx)
}

export async function idbPutMany<T>(db: IDBDatabase, storeName: string, values: T[]): Promise<void> {
  if (values.length === 0)
    return
  const tx = db.transaction(storeName, 'readwrite')
  const store = tx.objectStore(storeName)
  for (const value of values)
    store.put(value)
  await idbTransactionDone(tx)
}

export async function idbDelete(db: IDBDatabase, storeName: string, key: IDBValidKey): Promise<void> {
  const tx = db.transaction(storeName, 'readwrite')
  tx.objectStore(storeName).delete(key)
  await idbTransactionDone(tx)
}

export async function idbClear(db: IDBDatabase, storeName: string): Promise<void> {
  const tx = db.transaction(storeName, 'readwrite')
  tx.objectStore(storeName).clear()
  await idbTransactionDone(tx)
}
