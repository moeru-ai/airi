import type { StoredCharacterRow, StoredToolCardRow } from './entity-cache'
import type { LegacyV0SettingTarget } from './legacy-v0-settings'
import type { LocalProfile } from './profiles'
import type { DeviceSettingRecord, SettingRecord } from './settings-runtime'

import { ANTI_FOUC_STORAGE_KEYS, writeAntiFoucMirror } from './anti-fouc'
import {
  BLOBS_STORES,
  CLIENT_STORAGE_SCHEMA_VERSION,
  deleteIndexedDatabaseByName,
  DEVICE_STORES,
  generateProfileId,
  idbGet,
  idbGetAll,
  idbGetKey,
  idbPut,
  idbPutMany,
  idbTransactionDone,
  isIndexedDbAvailable,
  openBlobsDatabase,
  openDeviceDatabase,
  openProfileDatabase,
  PROFILE_STORES,
} from './client-db'
import { planLegacyLocalStore, planLegacyRecipeState } from './legacy-v0-plan'
import { legacyV0SettingTarget } from './legacy-v0-settings'

export const V0_MIGRATED_AT_KEY = 'meta/v0-migrated-at'
export const SCHEMA_VERSION_KEY = 'meta/schema-version'

const MIGRATION_LOCK_NAME = 'airi:client-storage:migrate-v0-v1'
const LEGACY_CARDS_STORAGE_KEY = 'airi-cards'
const LEGACY_TOOL_CARDS_STORAGE_KEY = 'tool-cards/cards'
const LEGACY_MEMORY_ENTRIES_STORAGE_KEY = 'memory/entries'
const LEGACY_RECIPES_STORAGE_KEY = 'recipes/custom'
/** The `localStorage` keys of v0 that hold a whole collection. Each of them moves into an object store. */
const LEGACY_COLLECTION_STORAGE_KEYS = new Set<string>([
  LEGACY_CARDS_STORAGE_KEY,
  LEGACY_TOOL_CARDS_STORAGE_KEY,
  LEGACY_MEMORY_ENTRIES_STORAGE_KEY,
  LEGACY_RECIPES_STORAGE_KEY,
])

/** The base that v0 put before each key of the `local` and the `outbox` storage. Both shared the `keyval-store` database. */
const LEGACY_LOCAL_KEY_BASE = 'airi-local:'
const LEGACY_OUTBOX_KEY_BASE = 'airi-sync-queue:'

/** The IndexedDB databases of v0, with the object store that held the records of each. */
const LEGACY_DATABASES = {
  keyval: { name: 'keyval-store', store: 'keyval' },
  device: { name: 'localforage', store: 'keyvaluepairs' },
  chatAssets: { name: 'airi-chat-assets', store: 'assets' },
  memory: { name: 'airi-memory', store: 'entries' },
  recipes: { name: 'airi-recipes', store: 'recipes' },
  recipeStorage: { name: 'airi-recipe-storage', store: 'records' },
  stickers: { name: 'airi-sticker-library', store: 'records' },
  trash: { name: 'airi-trash', store: 'items' },
} as const

const ANTI_FOUC_KEY_SET = new Set<string>(Object.values(ANTI_FOUC_STORAGE_KEYS))

/**
 * Tells whether the migrator moved this `localStorage` key of v0 into IndexedDB.
 * The mirrors that paint the first frame, and every key that the catalog does not know, are not such keys.
 */
function isMigratedLegacyLocalStorageKey(key: string): boolean {
  if (LEGACY_COLLECTION_STORAGE_KEYS.has(key))
    return true
  return !ANTI_FOUC_KEY_SET.has(key) && legacyV0SettingTarget(key) !== undefined
}

/** Where the desktop app of v0 kept the image generation choice, in `artistry/options.json`. */
const DESKTOP_ARTISTRY_PROVIDER: Extract<LegacyV0SettingTarget, { scope: 'profile' }> = { feature: 'artistry', scope: 'profile', key: 'artistry.provider', syncGroup: 'providers' }
const DESKTOP_ARTISTRY_GLOBALS: Extract<LegacyV0SettingTarget, { scope: 'profile' }> = { feature: 'artistry', scope: 'profile', key: 'artistry.globals', syncGroup: 'providers', secret: true }

function legacyProfileSettingRow(target: Extract<LegacyV0SettingTarget, { scope: 'profile' }>, value: unknown, now: number): SettingRecord {
  return {
    key: target.key,
    namespace: target.feature,
    value,
    revision: 0,
    dirty: 1,
    syncGroup: target.syncGroup,
    secret: target.secret ?? false,
    ...(target.mirror ? { mirror: target.mirror } : {}),
    updatedAt: now,
    deletedAt: null,
  }
}

export interface LegacyDesktopArtistryConfig {
  artistryProvider?: string
  artistryGlobals?: Record<string, unknown>
}

export interface V0MigrationOptions {
  legacyDesktopArtistry?: LegacyDesktopArtistryConfig | null
  /** Runs when this device has data of v0 to move, before the move starts. A device that moved it already never calls it. */
  onMoveStart?: () => void
}

export interface V0MigrationResult {
  migrated: boolean
  /** The account that the initial profile binds to after the move, when v0 names one. */
  detectedBoundAccountId: string | null
  /** The other accounts that have chats on this device. Each got its own profile. */
  separatedAccountIds: string[]
  migratedSettingsCount: number
  migratedCharactersCount: number
  migratedToolCardsCount: number
  migratedIdbEntriesCount: number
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

async function runWithMigrationLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator & {
    locks?: { request: <R>(name: string, fn: () => Promise<R>) => Promise<R> }
  } | undefined)?.locks
  if (locks && typeof locks.request === 'function')
    return await locks.request(MIGRATION_LOCK_NAME, task)
  return await task()
}

interface LegacyBinaryRow {
  row: { key: string, value: unknown }
  source: { name: string, store: string }
  sourceKey: string
}

/** Moves this many binary records in one write, so a large library never needs two full copies at once. */
const LEGACY_BINARY_BATCH_SIZE = 16

/**
 * Moves binary records of v0 into `blobs` one batch at a time: write, read back, then remove the v0 record.
 *
 * A failed write, for example when the browser is out of quota, aborts its whole transaction. The batch then stays
 * in v0, every earlier batch is complete in `blobs`, and the next start moves the rest. No record is ever in neither place.
 */
async function moveLegacyBinaries(blobsDb: IDBDatabase, rows: readonly LegacyBinaryRow[]): Promise<void> {
  for (let start = 0; start < rows.length; start += LEGACY_BINARY_BATCH_SIZE) {
    const batch = rows.slice(start, start + LEGACY_BINARY_BATCH_SIZE)
    await idbPutMany(blobsDb, BLOBS_STORES.files, batch.map(entry => entry.row))
    const stored = await Promise.all(batch.map(entry => idbGetKey(blobsDb, BLOBS_STORES.files, entry.row.key)))
    const moved = batch.filter((_, index) => stored[index] !== undefined)
    if (moved.length !== batch.length)
      throw new Error('A binary record of v0 is missing from the blobs database after its write.')

    const bySource = new Map<string, { source: LegacyBinaryRow['source'], keys: string[] }>()
    for (const entry of moved) {
      const group = bySource.get(entry.source.name) ?? { source: entry.source, keys: [] }
      group.keys.push(entry.sourceKey)
      bySource.set(entry.source.name, group)
    }
    for (const { source, keys } of bySource.values())
      await deleteLegacyIdbKeys(source.name, source.store, keys)
  }
}

/** Removes records from a database of v0. A database that is gone has nothing to remove. */
async function deleteLegacyIdbKeys(dbName: string, storeName: string, keys: readonly string[]): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(dbName)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error(`Failed to open legacy DB "${dbName}"`))
  })
  try {
    if (!db.objectStoreNames.contains(storeName))
      return
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    for (const key of keys)
      store.delete(key)
    await idbTransactionDone(tx)
  }
  finally {
    db.close()
  }
}

async function executeV0ToV1Migration(profileId: string, options?: V0MigrationOptions): Promise<V0MigrationResult> {
  if (!isIndexedDbAvailable()) {
    return {
      migrated: false,
      detectedBoundAccountId: null,
      separatedAccountIds: [],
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
      separatedAccountIds: [],
      migratedSettingsCount: 0,
      migratedCharactersCount: 0,
      migratedToolCardsCount: 0,
      migratedIdbEntriesCount: 0,
    }
  }

  options?.onMoveStart?.()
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
        }
        catch {}
        continue
      }

      const target = legacyV0SettingTarget(key)
      if (!target)
        continue

      const value = parseLegacyLocalStorageValue(raw)
      if (target.scope === 'profile') {
        if (!existingProfileSettings.has(target.key)) {
          existingProfileSettings.add(target.key)
          profileSettingRows.push(legacyProfileSettingRow(target, value, now))
          if (target.mirror)
            writeAntiFoucMirror(target.mirror, value)
        }
      }
      else {
        if (!existingDeviceSettings.has(target.key)) {
          existingDeviceSettings.add(target.key)
          deviceSettingRows.push({
            key: target.key,
            namespace: target.feature,
            value,
            updatedAt: now,
          })
        }
      }
    }
  }

  // 2. Migrate legacy desktop artistry/options.json when provided by Electron host.
  if (options?.legacyDesktopArtistry) {
    const { artistryProvider, artistryGlobals } = options.legacyDesktopArtistry
    if (typeof artistryProvider === 'string' && !existingProfileSettings.has(DESKTOP_ARTISTRY_PROVIDER.key)) {
      existingProfileSettings.add(DESKTOP_ARTISTRY_PROVIDER.key)
      profileSettingRows.push(legacyProfileSettingRow(DESKTOP_ARTISTRY_PROVIDER, artistryProvider, now))
    }
    if (artistryGlobals && typeof artistryGlobals === 'object' && !existingProfileSettings.has(DESKTOP_ARTISTRY_GLOBALS.key)) {
      existingProfileSettings.add(DESKTOP_ARTISTRY_GLOBALS.key)
      profileSettingRows.push(legacyProfileSettingRow(DESKTOP_ARTISTRY_GLOBALS, artistryGlobals, now))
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
  ] = await Promise.all(
    [
      LEGACY_DATABASES.keyval,
      LEGACY_DATABASES.device,
      LEGACY_DATABASES.chatAssets,
      LEGACY_DATABASES.memory,
      LEGACY_DATABASES.recipes,
      LEGACY_DATABASES.recipeStorage,
      LEGACY_DATABASES.stickers,
      LEGACY_DATABASES.trash,
    ].map(database => readLegacyIdbStore(database.name, database.store, existingDbNames)),
  )

  // Each binary record names the v0 record that it came from, so the move can remove that copy after the write.
  const blobRows: LegacyBinaryRow[] = []
  const memoryRows: Array<{ id: string, value: unknown }> = [...legacyLocalStorageMemoryRows]
  const recipeRows: Array<{ id: string, value: unknown }> = [...legacyLocalStorageRecipeRows]
  const assetsIndexRows: Array<{ key: string, value: unknown }> = []
  const trashRows: Array<{ key: string, value: unknown }> = []

  // v0 kept the chats of each account apart. The plan gives each account its own profile, so they stay apart.
  const localPlan = planLegacyLocalStore(
    legacyKeyval
      .filter(([rawKey]) => rawKey.startsWith(LEGACY_LOCAL_KEY_BASE))
      .map(([rawKey, value]) => [rawKey.slice(LEGACY_LOCAL_KEY_BASE.length), value] as const),
  )
  const recipeStatePlan = planLegacyRecipeState(legacyRecipeStorage, localPlan)
  const syncMetaRows: Array<{ key: string, value: unknown }> = [...localPlan.initialRows]
  for (const [rawKey, value] of legacyKeyval) {
    if (rawKey.startsWith(LEGACY_OUTBOX_KEY_BASE))
      syncMetaRows.push({ key: `outbox:${rawKey.slice(LEGACY_OUTBOX_KEY_BASE.length)}`, value })
  }

  for (const [key, value] of legacyLocalforage)
    blobRows.push({ row: { key: `device:${key}`, value }, source: LEGACY_DATABASES.device, sourceKey: key })
  for (const [key, value] of legacyChatAssets)
    blobRows.push({ row: { key: `chat-assets:${key}`, value }, source: LEGACY_DATABASES.chatAssets, sourceKey: key })
  for (const [key, value] of legacyMemory)
    memoryRows.push({ id: key, value })
  for (const [key, value] of legacyRecipes)
    recipeRows.push({ id: key, value })
  for (const [key, value] of legacyStickers) {
    if (key.startsWith('images:'))
      blobRows.push({ row: { key: `stickers-images:${key.slice('images:'.length)}`, value }, source: LEGACY_DATABASES.stickers, sourceKey: key })
    else
      assetsIndexRows.push({ key: `stickers:${key}`, value })
  }
  for (const [key, value] of legacyTrash)
    trashRows.push({ key, value })

  await Promise.all([
    idbPutMany(profileDb, PROFILE_STORES.syncMeta, syncMetaRows),
    idbPutMany(profileDb, PROFILE_STORES.memories, memoryRows),
    idbPutMany(profileDb, PROFILE_STORES.recipes, recipeRows),
    idbPutMany(profileDb, PROFILE_STORES.recipeState, recipeStatePlan.initialRows),
    idbPutMany(profileDb, PROFILE_STORES.assetsIndex, assetsIndexRows),
    idbPutMany(profileDb, PROFILE_STORES.trash, trashRows),
  ])

  // Models, backgrounds, motions, chat media, and sticker images can be hundreds of megabytes. Two copies of them can
  // pass the storage quota of a browser, so each one moves: it is written to `blobs`, read back, and only then removed
  // from its v0 database. The bytes are copied as they are, so no mapping can go wrong and no fallback copy is needed.
  await moveLegacyBinaries(blobsDb, blobRows)

  // 4. Give each other account that has chats on this device its own profile.
  // A run that stopped before the marker can run again. It finds the profile of an account by the account, so it
  // creates no second profile.
  const profileRows = await idbGetAll<LocalProfile>(deviceDb, DEVICE_STORES.profiles)
  let separatedEntriesCount = 0
  for (const [accountId, rows] of localPlan.accountRows) {
    let accountProfile = profileRows.find(row => row.boundAccountId === accountId)
    if (!accountProfile) {
      accountProfile = {
        id: generateProfileId(),
        name: `Profile ${profileRows.length + 1}`,
        boundAccountId: accountId,
        createdAt: now,
        lastUsedAt: now,
      }
      profileRows.push(accountProfile)
      await idbPut(deviceDb, DEVICE_STORES.profiles, accountProfile)
    }

    const accountDb = await openProfileDatabase(accountProfile.id)
    const recipeStateRows = recipeStatePlan.accountRows.get(accountId) ?? []
    await Promise.all([
      idbPutMany(accountDb, PROFILE_STORES.syncMeta, [...rows, { key: SCHEMA_VERSION_KEY, value: CLIENT_STORAGE_SCHEMA_VERSION }]),
      idbPutMany(accountDb, PROFILE_STORES.recipeState, recipeStateRows),
    ])
    separatedEntriesCount += rows.length + recipeStateRows.length
  }

  // 5. Bind the initial profile to the account that used this device last, when v0 names one.
  const detectedBoundAccountId = localPlan.primaryAccountId
  if (detectedBoundAccountId) {
    const profileRow = profileRows.find(row => row.id === profileId)
    if (profileRow && profileRow.boundAccountId === null) {
      await idbPut(deviceDb, DEVICE_STORES.profiles, {
        ...profileRow,
        boundAccountId: detectedBoundAccountId,
        lastUsedAt: now,
      } satisfies LocalProfile)
    }
  }

  // NOTICE:
  // The structured records of v0 stay where they are after the move: the `localStorage` keys and the IndexedDB
  // databases, except the binary files that `moveLegacyBinaries` moved. The move reads every card, connection, and
  // setting once. A wrong mapping that shows after a release needs the
  // source records for a repair, and a device without an account has no other copy.
  // Source/context: `docs/ai/adr/2026-12-17-local-profiles.md`, milestone M4.
  // Removal condition: two stable releases after M1. The step that removes the migrator calls `purgeLegacyV0Storage`.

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
    separatedAccountIds: [...localPlan.accountRows.keys()],
    migratedSettingsCount: profileSettingRows.length + deviceSettingRows.length,
    migratedCharactersCount: characterRows.length,
    migratedToolCardsCount: toolCardRows.length,
    migratedIdbEntriesCount: syncMetaRows.length + blobRows.length + memoryRows.length + recipeRows.length + recipeStatePlan.initialRows.length + assetsIndexRows.length + trashRows.length + separatedEntriesCount,
  }
}

/**
 * Runs the idempotent `v0 -> v1` client storage migrator under a cross-window Web Lock.
 */
export async function migrateV0ToV1(profileId: string, options?: V0MigrationOptions): Promise<V0MigrationResult> {
  return await runWithMigrationLock(() => executeV0ToV1Migration(profileId, options))
}

/**
 * Removes the records of v0 that the migrator left in place: its `localStorage` keys and its IndexedDB databases.
 *
 * Use when:
 * - The user deletes the data of the device. The kept records hold the same chats, cards, and API keys.
 * - The migrator is removed, two stable releases after M1.
 *
 * The marker of the migration stays in `device`, so the next start does not move the removed records again.
 */
export async function purgeLegacyV0Storage(): Promise<void> {
  const storage = typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null
  if (storage) {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key !== null && isMigratedLegacyLocalStorageKey(key))
        keys.push(key)
    }
    for (const key of keys)
      storage.removeItem(key)
  }

  if (!isIndexedDbAvailable())
    return
  const existingNames = await listExistingDatabaseNames()
  await Promise.all(
    Object.values(LEGACY_DATABASES)
      .filter(database => !existingNames || existingNames.has(database.name))
      .map(database => deleteIndexedDatabaseByName(database.name)),
  )
}
