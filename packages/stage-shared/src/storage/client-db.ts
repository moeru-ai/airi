import type { Table } from 'dexie'

import type { AntiFoucMirrorKey } from './anti-fouc'
import type { SettingsSyncGroup } from './settings-registry'

import Dexie from 'dexie'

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

/**
 * The key prefix of each kind of file in `blobs.files`. The unstorage mounts of `stage-ui`, the v0 migrator, and the
 * MMD motion library write with these prefixes, so one file has the same key for every reader.
 */
export const BLOB_KEY_PREFIXES = {
  /** Imported display models, backgrounds, and motions. */
  device: 'device:',
  chatAssets: 'chat-assets:',
  stickerImages: 'stickers-images:',
} as const

export const PROFILE_STORES = {
  settings: 'settings',
  characters: 'characters',
  chats: 'chats',
  messages: 'messages',
  memories: 'memories',
  recipes: 'recipes',
  recipeState: 'recipe_state',
  recipeHistory: 'recipe_history',
  recipeLocals: 'recipe_locals',
  cardCalls: 'card_calls',
  toolCards: 'tool_cards',
  assetsIndex: 'assets_index',
  trash: 'trash',
  syncMeta: 'sync_meta',
} as const

export type ProfileStoreName = typeof PROFILE_STORES[keyof typeof PROFILE_STORES]

/**
 * Isomorphic setting record stored in `profile-<id>.settings` and mirrored 1:1 on the cloud
 * (where the server adds `user_id` ACL enforcement and issues monotonic `revision` values).
 */
export interface SettingRecord<T = unknown> {
  key: string
  /** The feature that declared the setting. Indexed, so a feature can list its settings. */
  namespace: string
  value: T
  /** Server-issued monotonic revision. `0` until acknowledged by cloud sync. */
  revision: number
  /** `1` when changed locally and awaiting push; `0` when clean. Indexed for O(dirty) queries. */
  dirty: 0 | 1
  syncGroup: SettingsSyncGroup
  secret: boolean
  /**
   * The account keeps one field for each entry of the value. The declaration says so, and the stored row keeps it for
   * a setting of a newer client that this client did not declare.
   */
  syncEntries?: boolean
  /** The `localStorage` key that mirrors the value for the first frame, when the setting has one. */
  mirror?: AntiFoucMirrorKey
  /** When this version was written. The newest version of a key wins in every window. */
  updatedAt: number
  deletedAt: number | null
}

/** Device-only setting record stored in `device.device_settings`. Never leaves the device. */
export interface DeviceSettingRecord<T = unknown> {
  key: string
  /** The feature that declared the setting. */
  namespace: string
  value: T
  updatedAt: number
}

/**
 * One client-local profile stored in `device.profiles`.
 * All profiles (including the initial profile) use a 12-character lowercase alphanumeric ID.
 * The cloud server knows only accounts (`boundAccountId`).
 */
export interface LocalProfile {
  id: string
  name: string
  boundAccountId: string | null
  createdAt: number
  lastUsedAt: number
}

export interface StoredCharacterRow<T = unknown> {
  id: string
  card: T
  revision: number
  dirty: 0 | 1
  updatedAt: number
  deletedAt: number | null
}

export interface StoredToolCardRow<T = unknown> {
  key: string
  card: T
  dirty: 0 | 1
  updatedAt: number
  deletedAt: number | null
}

/** A record of a key-value store, for example `sync_meta` or `blobs.files`. unstorage mounts read and write these. */
export interface KeyValueRow<T = unknown> {
  key: string
  value: T
}

/** A record of an entity store that is keyed by `id`, for example `memories` or `recipes`. */
export interface IdValueRow<T = unknown> {
  id: string
  value: T
}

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

/** The device registry: profiles and the settings that belong to this device only. */
export class DeviceDatabase extends Dexie {
  profiles!: Table<LocalProfile, string>
  device_settings!: Table<DeviceSettingRecord, string>

  constructor() {
    super(DEVICE_DB_NAME)
    this.version(CLIENT_STORAGE_SCHEMA_VERSION).stores({
      [DEVICE_STORES.profiles]: 'id, boundAccountId',
      [DEVICE_STORES.deviceSettings]: 'key, namespace',
    })
  }
}

/** The binary files of the device. Every profile reads the same pool, so a large model is never stored twice. */
export class BlobsDatabase extends Dexie {
  files!: Table<KeyValueRow, string>

  constructor() {
    super(BLOBS_DB_NAME)
    this.version(CLIENT_STORAGE_SCHEMA_VERSION).stores({
      [BLOBS_STORES.files]: 'key',
    })
  }
}

/** The records of one profile. `dirty` and `deletedAt` are indexed for the cloud sync. */
export class ProfileDatabase extends Dexie {
  settings!: Table<SettingRecord, string>
  characters!: Table<StoredCharacterRow, string>
  chats!: Table<{ id: string, characterId?: string }, string>
  messages!: Table<{ id: string, sessionId?: string }, string>
  memories!: Table<IdValueRow, string>
  recipes!: Table<IdValueRow, string>
  recipe_state!: Table<KeyValueRow, string>
  recipe_history!: Table<KeyValueRow, string>
  recipe_locals!: Table<KeyValueRow, string>
  card_calls!: Table<KeyValueRow, string>
  tool_cards!: Table<StoredToolCardRow, string>
  assets_index!: Table<KeyValueRow, string>
  trash!: Table<KeyValueRow, string>
  sync_meta!: Table<KeyValueRow, string>

  constructor(profileId: string) {
    super(profileDatabaseName(profileId))
    this.version(CLIENT_STORAGE_SCHEMA_VERSION).stores({
      [PROFILE_STORES.settings]: 'key, namespace, syncGroup, dirty, deletedAt',
      [PROFILE_STORES.characters]: 'id, dirty, deletedAt',
      [PROFILE_STORES.chats]: 'id, characterId, dirty, deletedAt',
      [PROFILE_STORES.messages]: 'id, sessionId, dirty, deletedAt',
      [PROFILE_STORES.memories]: 'id, persona, dirty, deletedAt',
      [PROFILE_STORES.recipes]: 'id, dirty, deletedAt',
      [PROFILE_STORES.recipeState]: 'key, dirty',
      [PROFILE_STORES.toolCards]: 'key, dirty, deletedAt',
      [PROFILE_STORES.assetsIndex]: 'key, kind, dirty, deletedAt',
      [PROFILE_STORES.trash]: 'key, kind, deletedAt',
      [PROFILE_STORES.syncMeta]: 'key',
    })
    // Dexie keeps the tables of version 1 and adds this one. An app that knows only version 1 still opens the database.
    this.version(2).stores({
      [PROFILE_STORES.recipeHistory]: 'key',
    })
    this.version(3).stores({
      [PROFILE_STORES.recipeLocals]: 'key',
      [PROFILE_STORES.cardCalls]: 'key',
    })
  }
}

/**
 * One Dexie handle per database name for this window. Dexie opens a handle on its first query, and reopens it after
 * another window deletes or upgrades the database, so callers never wait for an open step.
 */
const databases = new Map<string, Dexie>()

function cachedDatabase<T extends Dexie>(name: string, create: () => T): T {
  const cached = databases.get(name)
  if (cached)
    return cached as T
  const created = create()
  databases.set(name, created)
  return created
}

export function deviceDatabase(): DeviceDatabase {
  return cachedDatabase(DEVICE_DB_NAME, () => new DeviceDatabase())
}

export function blobsDatabase(): BlobsDatabase {
  return cachedDatabase(BLOBS_DB_NAME, () => new BlobsDatabase())
}

export function profileDatabase(profileId: string): ProfileDatabase {
  return cachedDatabase(profileDatabaseName(profileId), () => new ProfileDatabase(profileId))
}

export function closeClientDatabase(name: string): void {
  const database = databases.get(name)
  if (!database)
    return
  databases.delete(name)
  database.close()
}

export function closeAllClientDatabases(): void {
  for (const name of [...databases.keys()])
    closeClientDatabase(name)
}

/**
 * Deletes one IndexedDB database. A connection that another window or library keeps open blocks the deletion.
 * The browser then finishes it when that connection closes, and this call returns without waiting for it.
 */
export async function deleteIndexedDatabaseByName(name: string): Promise<void> {
  if (!isIndexedDbAvailable())
    return

  closeClientDatabase(name)
  const target = new Dexie(name)
  const blocked = new Promise<void>(resolve => target.on('blocked', () => resolve()))
  try {
    await Promise.race([target.delete(), blocked])
  }
  catch (error) {
    console.warn(`[client-storage] Failed to delete IndexedDB "${name}":`, error)
  }
}

export async function deleteProfileDatabase(profileId: string): Promise<void> {
  await deleteIndexedDatabaseByName(profileDatabaseName(profileId))
}

/**
 * Lists the IndexedDB databases of this origin, or `null` when the browser cannot list them.
 *
 * `Dexie.getDatabaseNames` is not used: without `indexedDB.databases()` it lists only the databases that Dexie
 * created, and the v0 databases are not among them. `null` makes the caller open each database it needs instead.
 */
export async function listDatabaseNames(): Promise<Set<string> | null> {
  if (!isIndexedDbAvailable() || typeof globalThis.indexedDB.databases !== 'function')
    return null
  try {
    const list = await globalThis.indexedDB.databases()
    return new Set(list.map(entry => entry.name).filter((name): name is string => typeof name === 'string'))
  }
  catch {
    return null
  }
}
