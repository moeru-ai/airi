import type { StoredCharacterRow, StoredToolCardRow } from './entity-cache'
import type { LocalProfile } from './profiles'
import type { DeviceSettingRecord, SettingRecord } from './settings-runtime'

import { ANTI_FOUC_STORAGE_KEYS, writeAntiFoucMirror } from './anti-fouc'
import {
  BLOBS_STORES,
  CLIENT_STORAGE_SCHEMA_VERSION,
  DEVICE_STORES,
  idbGet,
  idbGetAll,
  idbPut,
  idbPutMany,
  isIndexedDbAvailable,
  openBlobsDatabase,
  openDeviceDatabase,
  openProfileDatabase,
  PROFILE_STORES,
} from './client-db'
import { resolveLegacyLocalStorageDescriptor, resolveProfileSettingDescriptor } from './settings-catalog'

export const V0_MIGRATED_AT_KEY = 'meta/v0-migrated-at'
export const SCHEMA_VERSION_KEY = 'meta/schema-version'
export const UNIFIED_CHAT_INDEX_STORAGE_KEY = 'local:chat/index/profile'

const MIGRATION_LOCK_NAME = 'airi:client-storage:migrate-v0-v1'
const LEGACY_CARDS_STORAGE_KEY = 'airi-cards'
const LEGACY_TOOL_CARDS_STORAGE_KEY = 'tool-cards/cards'
const LEGACY_MEMORY_ENTRIES_STORAGE_KEY = 'memory/entries'
const LEGACY_RECIPES_STORAGE_KEY = 'recipes/custom'

const ANTI_FOUC_KEY_SET = new Set<string>(Object.values(ANTI_FOUC_STORAGE_KEYS))

export interface LegacyDesktopArtistryConfig {
  artistryProvider?: string
  artistryGlobals?: Record<string, unknown>
}

export interface V0MigrationOptions {
  legacyDesktopArtistry?: LegacyDesktopArtistryConfig | null
}

export interface V0MigrationResult {
  migrated: boolean
  detectedBoundAccountId: string | null
  migratedSettingsCount: number
  migratedCharactersCount: number
  migratedToolCardsCount: number
  migratedIdbEntriesCount: number
}

interface LegacyChatIndexLike {
  userId?: string
  characters?: Record<string, {
    activeSessionId?: string
    sessions?: Record<string, { updatedAt?: number, [key: string]: unknown }>
  }>
}

/**
 * Parses a legacy `localStorage` string written by VueUse or raw `localStorage.setItem`.
 * Preserves long numeric IDs (such as 18-digit Discord snowflakes) as strings when `Number` would lose precision.
 */
export function parseLegacyLocalStorageValue(raw: string): unknown {
  if (raw === 'true')
    return true
  if (raw === 'false')
    return false
  if (raw === 'null')
    return null

  if ((raw.startsWith('{') && raw.endsWith('}'))
    || (raw.startsWith('[') && raw.endsWith(']'))
    || (raw.startsWith('"') && raw.endsWith('"'))) {
    try {
      return JSON.parse(raw)
    }
    catch {
      return raw
    }
  }

  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw)
    if (Number.isFinite(num) && String(num) === raw)
      return num
  }

  return raw
}

async function listExistingDatabaseNames(): Promise<Set<string> | null> {
  if (!isIndexedDbAvailable())
    return null
  const idbWithList = globalThis.indexedDB as IDBFactory & {
    databases?: () => Promise<Array<{ name?: string }>>
  }
  if (typeof idbWithList.databases !== 'function')
    return null
  try {
    const list = await idbWithList.databases()
    return new Set(list.map(entry => entry.name).filter((name): name is string => typeof name === 'string'))
  }
  catch {
    return null
  }
}

async function readLegacyIdbStore(
  dbName: string,
  storeName: string,
  existingNames: Set<string> | null,
): Promise<Array<[string, unknown]>> {
  if (!isIndexedDbAvailable())
    return []
  if (existingNames && !existingNames.has(dbName))
    return []

  let db: IDBDatabase | null = null
  let createdEmpty = false
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = globalThis.indexedDB.open(dbName)
      request.onupgradeneeded = () => {
        // Opening a non-existent DB triggers an upgrade from version 0 with zero object stores.
        if (request.result.objectStoreNames.length === 0)
          createdEmpty = true
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error(`Failed to open legacy DB "${dbName}"`))
    })

    if (!db.objectStoreNames.contains(storeName))
      return []

    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const entries = await new Promise<Array<[string, unknown]>>((resolve, reject) => {
      const result: Array<[string, unknown]> = []
      const cursorReq = store.openCursor()
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result
        if (!cursor) {
          resolve(result)
          return
        }
        result.push([String(cursor.key), cursor.value])
        cursor.continue()
      }
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error(`Failed reading "${dbName}.${storeName}"`))
    })
    return entries
  }
  catch {
    return []
  }
  finally {
    db?.close()
    if (createdEmpty) {
      try {
        globalThis.indexedDB.deleteDatabase(dbName)
      }
      catch {}
    }
  }
}

function mergeLegacyChatIndexes(indexes: LegacyChatIndexLike[]): LegacyChatIndexLike | null {
  if (indexes.length === 0)
    return null

  const mergedCharacters: NonNullable<LegacyChatIndexLike['characters']> = {}
  for (const index of indexes) {
    if (!index?.characters || typeof index.characters !== 'object')
      continue
    for (const [characterId, charIndex] of Object.entries(index.characters)) {
      const existingChar = mergedCharacters[characterId] ?? { activeSessionId: charIndex.activeSessionId, sessions: {} }
      const mergedSessions = { ...(existingChar.sessions ?? {}) }
      for (const [sessionId, meta] of Object.entries(charIndex.sessions ?? {})) {
        const current = mergedSessions[sessionId]
        const currentUpdatedAt = typeof current?.updatedAt === 'number' ? current.updatedAt : -1
        const nextUpdatedAt = typeof meta?.updatedAt === 'number' ? meta.updatedAt : -1
        if (!current || nextUpdatedAt >= currentUpdatedAt)
          mergedSessions[sessionId] = meta
      }
      mergedCharacters[characterId] = {
        activeSessionId: charIndex.activeSessionId || existingChar.activeSessionId,
        sessions: mergedSessions,
      }
    }
  }

  return {
    userId: 'profile',
    characters: mergedCharacters,
  }
}

async function runWithMigrationLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator & {
    locks?: { request: <R>(name: string, fn: () => Promise<R>) => Promise<R> }
  } | undefined)?.locks
  if (locks && typeof locks.request === 'function')
    return await locks.request(MIGRATION_LOCK_NAME, task)
  return await task()
}

async function executeV0ToV1Migration(profileId: string, options?: V0MigrationOptions): Promise<V0MigrationResult> {
  if (!isIndexedDbAvailable()) {
    return {
      migrated: false,
      detectedBoundAccountId: null,
      migratedSettingsCount: 0,
      migratedCharactersCount: 0,
      migratedToolCardsCount: 0,
      migratedIdbEntriesCount: 0,
    }
  }

  const deviceDb = await openDeviceDatabase()
  const alreadyMigrated = await idbGet<DeviceSettingRecord>(deviceDb, DEVICE_STORES.deviceSettings, V0_MIGRATED_AT_KEY)
  if (alreadyMigrated) {
    return {
      migrated: false,
      detectedBoundAccountId: null,
      migratedSettingsCount: 0,
      migratedCharactersCount: 0,
      migratedToolCardsCount: 0,
      migratedIdbEntriesCount: 0,
    }
  }

  const now = Date.now()
  const [profileDb, blobsDb, existingDbNames] = await Promise.all([
    openProfileDatabase(profileId),
    openBlobsDatabase(),
    listExistingDatabaseNames(),
  ])

  const existingProfileSettings = new Set(
    (await idbGetAll<SettingRecord>(profileDb, PROFILE_STORES.settings)).map(row => row.key),
  )
  const existingDeviceSettings = new Set(
    (await idbGetAll<DeviceSettingRecord>(deviceDb, DEVICE_STORES.deviceSettings)).map(row => row.key),
  )

  const profileSettingRows: SettingRecord[] = []
  const deviceSettingRows: DeviceSettingRecord[] = []
  const characterRows: StoredCharacterRow[] = []
  const toolCardRows: StoredToolCardRow[] = []
  const legacyLocalStorageMemoryRows: Array<{ id: string, value: unknown }> = []
  const legacyLocalStorageRecipeRows: Array<{ id: string, value: unknown }> = []
  const localStorageKeysToRemove: string[] = []

  // 1. Migrate legacy localStorage keys (settings, characters, tool cards).
  const storage = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null
  if (storage) {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key !== null)
        keys.push(key)
    }

    for (const key of keys) {
      const raw = storage.getItem(key)
      if (raw === null)
        continue

      if (key === LEGACY_CARDS_STORAGE_KEY) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] && typeof entry[1] === 'object') {
                characterRows.push({
                  id: entry[0],
                  card: entry[1],
                  revision: 0,
                  dirty: 1,
                  updatedAt: now,
                  deletedAt: null,
                })
              }
            }
          }
          localStorageKeysToRemove.push(key)
        }
        catch {}
        continue
      }

      if (key === LEGACY_TOOL_CARDS_STORAGE_KEY) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            for (const card of parsed) {
              if (card && typeof card === 'object' && typeof (card as { key?: unknown }).key === 'string') {
                toolCardRows.push({
                  key: (card as { key: string }).key,
                  card,
                  dirty: 1,
                  updatedAt: now,
                  deletedAt: null,
                })
              }
            }
          }
          localStorageKeysToRemove.push(key)
        }
        catch {}
        continue
      }

      if (key === LEGACY_MEMORY_ENTRIES_STORAGE_KEY) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              if (entry && typeof entry === 'object' && typeof (entry as { body?: unknown }).body === 'string') {
                const record = entry as { description?: string, body: string, persona?: string, updatedAt?: number }
                const id = `migrated-${now}-${legacyLocalStorageMemoryRows.length}`
                legacyLocalStorageMemoryRows.push({
                  id,
                  value: {
                    id,
                    description: record.description ?? '',
                    body: record.body,
                    ...(record.persona ? { persona: record.persona } : {}),
                    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : now,
                  },
                })
              }
            }
          }
          localStorageKeysToRemove.push(key)
        }
        catch {}
        continue
      }

      if (key === LEGACY_RECIPES_STORAGE_KEY) {
        try {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed)) {
            for (const recipe of parsed) {
              if (recipe && typeof recipe === 'object' && typeof (recipe as { id?: unknown }).id === 'string') {
                const id = (recipe as { id: string }).id
                legacyLocalStorageRecipeRows.push({
                  id,
                  value: {
                    id,
                    recipe,
                    order: legacyLocalStorageRecipeRows.length + 1,
                    createdAt: now,
                    updatedAt: now,
                  },
                })
              }
            }
          }
          localStorageKeysToRemove.push(key)
        }
        catch {}
        continue
      }

      const descriptor = resolveLegacyLocalStorageDescriptor(key)
      if (!descriptor)
        continue

      const value = parseLegacyLocalStorageValue(raw)
      if (descriptor.scope === 'profile') {
        if (!existingProfileSettings.has(descriptor.key)) {
          existingProfileSettings.add(descriptor.key)
          profileSettingRows.push({
            key: descriptor.key,
            namespace: descriptor.namespace,
            value,
            revision: 0,
            dirty: 1,
            syncGroup: descriptor.syncGroup,
            secret: descriptor.secret,
            updatedAt: now,
            deletedAt: null,
          })
          if (descriptor.antiFoucKey)
            writeAntiFoucMirror(descriptor.antiFoucKey, value)
        }
      }
      else {
        if (!existingDeviceSettings.has(descriptor.key)) {
          existingDeviceSettings.add(descriptor.key)
          deviceSettingRows.push({
            key: descriptor.key,
            namespace: descriptor.namespace,
            value,
            updatedAt: now,
          })
        }
      }

      if (!ANTI_FOUC_KEY_SET.has(key))
        localStorageKeysToRemove.push(key)
    }
  }

  // 2. Migrate legacy desktop artistry/options.json when provided by Electron host.
  if (options?.legacyDesktopArtistry) {
    const { artistryProvider, artistryGlobals } = options.legacyDesktopArtistry
    if (typeof artistryProvider === 'string' && !existingProfileSettings.has('connections/artistry.provider')) {
      const desc = resolveProfileSettingDescriptor('connections/artistry.provider')
      existingProfileSettings.add(desc.key)
      profileSettingRows.push({
        key: desc.key,
        namespace: desc.namespace,
        value: artistryProvider,
        revision: 0,
        dirty: 1,
        syncGroup: desc.syncGroup,
        secret: desc.secret,
        updatedAt: now,
        deletedAt: null,
      })
    }
    if (artistryGlobals && typeof artistryGlobals === 'object' && !existingProfileSettings.has('connections/artistry.globals')) {
      const desc = resolveProfileSettingDescriptor('connections/artistry.globals')
      existingProfileSettings.add(desc.key)
      profileSettingRows.push({
        key: desc.key,
        namespace: desc.namespace,
        value: artistryGlobals,
        revision: 0,
        dirty: 1,
        syncGroup: desc.syncGroup,
        secret: desc.secret,
        updatedAt: now,
        deletedAt: null,
      })
    }
  }

  await Promise.all([
    idbPutMany(profileDb, PROFILE_STORES.settings, profileSettingRows),
    idbPutMany(deviceDb, DEVICE_STORES.deviceSettings, deviceSettingRows),
    idbPutMany(profileDb, PROFILE_STORES.characters, characterRows),
    idbPutMany(profileDb, PROFILE_STORES.toolCards, toolCardRows),
  ])

  // 3. Migrate legacy IndexedDB stores into `profile-<id>` and `blobs`.
  const [
    legacyKeyval,
    legacyLocalforage,
    legacyChatAssets,
    legacyMemory,
    legacyRecipes,
    legacyRecipeStorage,
    legacyStickers,
    legacyTrash,
  ] = await Promise.all([
    readLegacyIdbStore('keyval-store', 'keyval', existingDbNames),
    readLegacyIdbStore('localforage', 'keyvaluepairs', existingDbNames),
    readLegacyIdbStore('airi-chat-assets', 'assets', existingDbNames),
    readLegacyIdbStore('airi-memory', 'entries', existingDbNames),
    readLegacyIdbStore('airi-recipes', 'recipes', existingDbNames),
    readLegacyIdbStore('airi-recipe-storage', 'records', existingDbNames),
    readLegacyIdbStore('airi-sticker-library', 'records', existingDbNames),
    readLegacyIdbStore('airi-trash', 'items', existingDbNames),
  ])

  const syncMetaRows: Array<{ key: string, value: unknown }> = []
  const blobRows: Array<{ key: string, value: unknown }> = []
  const memoryRows: Array<{ id: string, value: unknown }> = [...legacyLocalStorageMemoryRows]
  const recipeRows: Array<{ id: string, value: unknown }> = [...legacyLocalStorageRecipeRows]
  const recipeStateRows: Array<{ key: string, value: unknown }> = []
  const assetsIndexRows: Array<{ key: string, value: unknown }> = []
  const trashRows: Array<{ key: string, value: unknown }> = []

  const syncedAccounts = new Set<string>()
  const legacyChatIndexes: LegacyChatIndexLike[] = []

  for (const [rawKey, value] of legacyKeyval) {
    if (rawKey.startsWith('airi-local:')) {
      const subKey = rawKey.slice('airi-local:'.length)
      if ((subKey === 'document-sync-accounts/character-cards' || subKey === 'document-sync-accounts/character-memories') && Array.isArray(value)) {
        for (const accountId of value) {
          if (typeof accountId === 'string' && accountId.trim())
            syncedAccounts.add(accountId.trim())
        }
      }
      if (subKey.startsWith('chat/index/') && value && typeof value === 'object') {
        legacyChatIndexes.push(value as LegacyChatIndexLike)
      }
      syncMetaRows.push({ key: `local:${subKey}`, value })
    }
    else if (rawKey.startsWith('airi-sync-queue:')) {
      const subKey = rawKey.slice('airi-sync-queue:'.length)
      syncMetaRows.push({ key: `outbox:${subKey}`, value })
    }
  }

  const mergedChatIndex = mergeLegacyChatIndexes(legacyChatIndexes)
  if (mergedChatIndex)
    syncMetaRows.push({ key: UNIFIED_CHAT_INDEX_STORAGE_KEY, value: mergedChatIndex })

  for (const [key, value] of legacyLocalforage)
    blobRows.push({ key: `device:${key}`, value })
  for (const [key, value] of legacyChatAssets)
    blobRows.push({ key: `chat-assets:${key}`, value })
  for (const [key, value] of legacyMemory)
    memoryRows.push({ id: key, value })
  for (const [key, value] of legacyRecipes)
    recipeRows.push({ id: key, value })
  for (const [key, value] of legacyRecipeStorage)
    recipeStateRows.push({ key, value })
  for (const [key, value] of legacyStickers) {
    if (key.startsWith('images:'))
      blobRows.push({ key: `stickers-images:${key.slice('images:'.length)}`, value })
    else
      assetsIndexRows.push({ key: `stickers:${key}`, value })
  }
  for (const [key, value] of legacyTrash)
    trashRows.push({ key, value })

  await Promise.all([
    idbPutMany(profileDb, PROFILE_STORES.syncMeta, syncMetaRows),
    idbPutMany(blobsDb, BLOBS_STORES.files, blobRows),
    idbPutMany(profileDb, PROFILE_STORES.memories, memoryRows),
    idbPutMany(profileDb, PROFILE_STORES.recipes, recipeRows),
    idbPutMany(profileDb, PROFILE_STORES.recipeState, recipeStateRows),
    idbPutMany(profileDb, PROFILE_STORES.assetsIndex, assetsIndexRows),
    idbPutMany(profileDb, PROFILE_STORES.trash, trashRows),
  ])

  // 4. Attribute the initial profile to a prior synced cloud account when unambiguous.
  let detectedBoundAccountId: string | null = null
  if (syncedAccounts.size === 1) {
    detectedBoundAccountId = [...syncedAccounts][0]
    const profileRow = await idbGet<LocalProfile>(deviceDb, DEVICE_STORES.profiles, profileId)
    if (profileRow && profileRow.boundAccountId === null) {
      await idbPut(deviceDb, DEVICE_STORES.profiles, {
        ...profileRow,
        boundAccountId: detectedBoundAccountId,
        lastUsedAt: now,
      } satisfies LocalProfile)
    }
  }

  // 5. Remove migrated legacy keys from localStorage (leaving only anti-FOUC mirrors and auth tokens).
  if (storage) {
    for (const key of localStorageKeysToRemove) {
      try {
        storage.removeItem(key)
      }
      catch {}
    }
  }

  // 6. Stamp migration markers in both `device` and `profile-<id>`.
  await Promise.all([
    idbPut(deviceDb, DEVICE_STORES.deviceSettings, {
      key: V0_MIGRATED_AT_KEY,
      namespace: 'meta',
      value: now,
      updatedAt: now,
    } satisfies DeviceSettingRecord),
    idbPut(deviceDb, DEVICE_STORES.deviceSettings, {
      key: SCHEMA_VERSION_KEY,
      namespace: 'meta',
      value: CLIENT_STORAGE_SCHEMA_VERSION,
      updatedAt: now,
    } satisfies DeviceSettingRecord),
    idbPut(profileDb, PROFILE_STORES.syncMeta, {
      key: SCHEMA_VERSION_KEY,
      value: CLIENT_STORAGE_SCHEMA_VERSION,
    }),
  ])

  return {
    migrated: true,
    detectedBoundAccountId,
    migratedSettingsCount: profileSettingRows.length + deviceSettingRows.length,
    migratedCharactersCount: characterRows.length,
    migratedToolCardsCount: toolCardRows.length,
    migratedIdbEntriesCount: syncMetaRows.length + blobRows.length + memoryRows.length + recipeRows.length + recipeStateRows.length + assetsIndexRows.length + trashRows.length,
  }
}

/**
 * Runs the idempotent `v0 -> v1` client storage migrator under a cross-window Web Lock.
 */
export async function migrateV0ToV1(profileId: string, options?: V0MigrationOptions): Promise<V0MigrationResult> {
  return await runWithMigrationLock(() => executeV0ToV1Migration(profileId, options))
}
