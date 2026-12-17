import {
  ackSyncedProfileSetting,
  ANTI_FOUC_STORAGE_KEYS,
  applyRemoteProfileSetting,
  BLOBS_STORES,
  bootstrapClientStorage,
  createLocalProfile,
  defineProfileSetting,
  deleteIndexedDatabaseByName,
  deleteLocalProfile,
  DEVICE_STORES,
  flushAllClientStorage,
  getBootLocalProfile,
  getDeviceSettingValue,
  getProfileSettingRecord,
  getProfileSettingValue,
  hydrateProfilesFromDevice,
  idbDelete,
  idbGet,
  idbGetAll,
  idbPut,
  listDirtyProfileSettings,
  listLocalProfiles,
  listProfileSettingsByNamespace,
  openBlobsDatabase,
  openDeviceDatabase,
  openProfileDatabase,
  PROFILE_CHAT_SCOPE_ID,
  PROFILE_STORES,
  purgeLegacyV0Storage,
  readCachedCharactersMap,
  readCachedToolCards,
  resetClientStorageForTesting,
  setProfileSettingValue,
  softDeleteProfileSetting,
  V0_MIGRATED_AT_KEY,
} from '@proj-airi/stage-shared/storage'
import { normalizeKey } from 'unstorage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { chatSessionsRepo } from './repos/chat-sessions.repo'
import { createStorageForProfile, storage } from './storage'

async function seedLegacyIdb(dbName: string, storeName: string, entries: Array<[string, unknown]>): Promise<void> {
  await deleteIndexedDatabaseByName(dbName)
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(storeName))
        req.result.createObjectStore(storeName)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const tx = db.transaction(storeName, 'readwrite')
  const store = tx.objectStore(storeName)
  for (const [key, value] of entries)
    store.put(value, key)
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

/** Every record of one store of a v0 database, or none when the database is gone. */
async function readLegacyIdb(dbName: string, storeName: string): Promise<Array<[string, unknown]>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    if (!db.objectStoreNames.contains(storeName))
      return []
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const [keys, values] = await Promise.all([
      new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = store.getAllKeys()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      }),
      new Promise<unknown[]>((resolve, reject) => {
        const req = store.getAll()
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      }),
    ])
    return keys.map((key, index) => [String(key), values[index]])
  }
  finally {
    db.close()
  }
}

/**
 * The key that v0 stored in `keyval-store` for a key of its `local` storage.
 * unstorage changes each `/` of a key to `:`, and the v0 driver put the base `airi-local` before it.
 */
const v0LocalKey = (key: string) => `airi-local:${normalizeKey(key)}`

function chatIndex(owner: string, characterId: string, sessions: Record<string, number>) {
  const [activeSessionId] = Object.keys(sessions)
  return {
    userId: owner,
    characters: {
      [characterId]: {
        activeSessionId,
        sessions: Object.fromEntries(Object.entries(sessions).map(([sessionId, updatedAt]) => [
          sessionId,
          { sessionId, userId: owner, characterId, createdAt: updatedAt, updatedAt },
        ])),
      },
    },
  }
}

function sessionRecord(sessionId: string, characterId: string) {
  return {
    meta: { sessionId, userId: 'unused', characterId, createdAt: 1, updatedAt: 1 },
    messages: [{ id: `${sessionId}-1`, role: 'user', content: 'hello' }],
  }
}

const LEGACY_DB_NAMES = [
  'keyval-store',
  'localforage',
  'airi-chat-assets',
  'airi-memory',
  'airi-recipes',
  'airi-recipe-storage',
  'airi-sticker-library',
  'airi-trash',
]

describe('client storage 3-database engine and v0->v1 migrator', () => {
  beforeEach(async () => {
    localStorage.clear()
    await Promise.all(LEGACY_DB_NAMES.map(name => deleteIndexedDatabaseByName(name)))
    await resetClientStorageForTesting({ bootstrap: false })
  })

  afterEach(async () => {
    localStorage.clear()
    await Promise.all(LEGACY_DB_NAMES.map(name => deleteIndexedDatabaseByName(name)))
    await resetClientStorageForTesting({ bootstrap: false })
  })

  it('migrates legacy localStorage, desktop artistry, and all legacy IndexedDB stores into profile/device/blobs', async () => {
    localStorage.setItem('settings/language', 'zh-Hans')
    localStorage.setItem('settings/theme/colors/hue', '180')
    localStorage.setItem('settings/live2d/render-scale', '2')
    localStorage.setItem('settings/models/m1/live2d/scale', '1.4')
    localStorage.setItem('settings/consciousness/reasoning', 'true')
    localStorage.setItem('settings/factorio/server-port', '34197')
    localStorage.setItem('auth/v1/token', 'keep-oidc-token')
    localStorage.setItem('airi-cards', JSON.stringify([['char-1', { name: 'Iru', version: '1.0' }]]))
    localStorage.setItem('tool-cards/cards', JSON.stringify([{
      key: 'weather#object',
      description: 'Weather card',
      program: 'Card()',
      createdAt: 100,
      usedAt: 200,
    }]))

    await seedLegacyIdb('keyval-store', 'keyval', [
      [v0LocalKey('document-sync-accounts/character-cards'), ['acct-legacy-1']],
      [v0LocalKey('chat/index/local'), chatIndex('local', 'char-1', { 'sess-local': 10 })],
      [v0LocalKey('chat/index/acct-legacy-1'), chatIndex('acct-legacy-1', 'char-1', { 'sess-cloud': 20 })],
      [v0LocalKey('chat/sessions/sess-local'), sessionRecord('sess-local', 'char-1')],
      [v0LocalKey('chat/sessions/sess-cloud'), sessionRecord('sess-cloud', 'char-1')],
      ['airi-sync-queue:pending-1', { op: 'upsert' }],
    ])
    await seedLegacyIdb('localforage', 'keyvaluepairs', [
      ['display-model-1', new Blob(['vrm-bytes'], { type: 'application/octet-stream' })],
    ])
    await seedLegacyIdb('airi-chat-assets', 'assets', [
      ['hash-1', { blob: new Blob(['img']), owners: ['sess-local'] }],
    ])
    await seedLegacyIdb('airi-memory', 'entries', [
      ['mem-1', { id: 'mem-1', description: 'Likes tea', body: 'Oolong', updatedAt: 1 }],
    ])
    await seedLegacyIdb('airi-sticker-library', 'records', [
      ['entries:st-1', { id: 'st-1', name: 'Smile' }],
      ['images:st-1', new Blob(['png-bytes'], { type: 'image/png' })],
    ])

    const result = await bootstrapClientStorage({
      legacyDesktopArtistry: {
        artistryProvider: 'replicate',
        artistryGlobals: { replicate: { apiKey: 'secret-key' } },
      },
    })

    expect(result.migration.migrated).toBe(true)
    expect(result.migration.detectedBoundAccountId).toBe('acct-legacy-1')
    expect(result.migration.separatedAccountIds).toEqual([])
    expect(result.profile.id).toMatch(/^[0-9a-z]{12}$/)
    expect(result.profile.boundAccountId).toBe('acct-legacy-1')

    expect(getProfileSettingValue('app.language')).toBe('zh-Hans')
    expect(getProfileSettingValue('theme.hue')).toBe(180)
    expect(getProfileSettingValue('avatar-model.m1.live2d.scale')).toBe(1.4)
    expect(getProfileSettingValue('consciousness.reasoning')).toBe(true)
    expect(getProfileSettingValue('artistry.provider')).toBe('replicate')
    expect(getDeviceSettingValue('live2d.render-scale')).toBe(2)
    expect(getDeviceSettingValue('factorio.server-port')).toBe(34197)

    // Characters & tool cards moved into profile-<id> object stores.
    expect(readCachedCharactersMap<{ name: string }>().get('char-1')?.name).toBe('Iru')
    expect(readCachedToolCards<{ key: string }>()).toHaveLength(1)

    // The records of v0 stay in `localStorage` after the move, so a repair can read them again.
    expect(localStorage.getItem('airi-cards')).not.toBeNull()
    expect(localStorage.getItem('tool-cards/cards')).not.toBeNull()
    expect(localStorage.getItem('settings/live2d/render-scale')).toBe('2')
    expect(localStorage.getItem('auth/v1/token')).toBe('keep-oidc-token')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('zh-Hans')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.hue)).toBe('180')

    // The chat store reads one index for the profile. It lists the chats from before the sign-in and of the account.
    const index = await chatSessionsRepo.getIndex(PROFILE_CHAT_SCOPE_ID)
    expect(index?.userId).toBe(PROFILE_CHAT_SCOPE_ID)
    expect(Object.keys(index?.characters['char-1'].sessions ?? {}).sort()).toEqual(['sess-cloud', 'sess-local'])
    expect(await chatSessionsRepo.getSession('sess-local')).toBeTruthy()
    expect(await chatSessionsRepo.getSession('sess-cloud')).toBeTruthy()

    // Heavy binaries live in shared `blobs.files`, sticker metadata in `profile-<id>.assets_index`.
    const profileDb = await openProfileDatabase(result.profile.id)
    const blobsDb = await openBlobsDatabase()
    expect(await idbGet(blobsDb, BLOBS_STORES.files, 'device:display-model-1')).toBeTruthy()
    expect(await idbGet(blobsDb, BLOBS_STORES.files, 'chat-assets:hash-1')).toBeTruthy()
    expect(await idbGet(blobsDb, BLOBS_STORES.files, 'stickers-images:st-1')).toBeTruthy()
    expect(await idbGet(profileDb, PROFILE_STORES.assetsIndex, 'stickers:entries:st-1')).toBeTruthy()
    expect(await idbGet(profileDb, PROFILE_STORES.memories, 'mem-1')).toBeTruthy()

    // Binary records move: the v0 copy goes after the write, so a large library is never stored twice.
    // Structured records of v0 stay for a repair. The sticker entries stay too.
    expect(await readLegacyIdb('localforage', 'keyvaluepairs')).toEqual([])
    expect(await readLegacyIdb('airi-chat-assets', 'assets')).toEqual([])
    expect((await readLegacyIdb('airi-sticker-library', 'records')).map(([key]) => key)).toEqual(['entries:st-1'])
    expect((await readLegacyIdb('airi-memory', 'entries')).map(([key]) => key)).toEqual(['mem-1'])
    // The splash shows the update notice only while the move runs.
    expect(document.documentElement.hasAttribute('data-boot-phase')).toBe(false)
  })

  // A library of models can pass the storage quota of the browser. A failed write must not leave a record in
  // neither place, and the next start must finish the move.
  it('moves binary records batch by batch, and finishes the move on the next start after a quota failure', async () => {
    const models = Array.from({ length: 20 }, (_, index) => [`model-${index}`, new Blob([`bytes-${index}`])] as [string, Blob])
    await seedLegacyIdb('localforage', 'keyvaluepairs', models)

    const originalPut = IDBObjectStore.prototype.put
    let blobWrites = 0
    const phases: Array<string | null> = []
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      const request = originalPut.apply(this, args)
      if (this.transaction.db.name === 'blobs' && this.name === BLOBS_STORES.files) {
        phases.push(document.documentElement.getAttribute('data-boot-phase'))
        blobWrites += 1
        // The second batch runs out of quota. The browser aborts the whole transaction.
        if (blobWrites === 17)
          this.transaction.abort()
      }
      return request
    }
    try {
      await expect(bootstrapClientStorage()).rejects.toBeTruthy()
    }
    finally {
      IDBObjectStore.prototype.put = originalPut
    }

    expect(phases.every(phase => phase === 'migrating')).toBe(true)
    expect(document.documentElement.hasAttribute('data-boot-phase')).toBe(false)
    const blobsDb = await openBlobsDatabase()
    const firstBlobKeys = (await idbGetAll<{ key: string }>(blobsDb, BLOBS_STORES.files)).map(row => row.key).sort()
    const remainingKeys = (await readLegacyIdb('localforage', 'keyvaluepairs')).map(([key]) => key).sort()
    // Each record is in exactly one place: the first batch moved, the failed batch stayed in v0.
    expect(firstBlobKeys).toHaveLength(16)
    expect(remainingKeys).toHaveLength(4)
    expect([...firstBlobKeys.map(key => key.replace(/^device:/, '')), ...remainingKeys].sort()).toEqual(models.map(([key]) => key).sort())
    const deviceDb = await openDeviceDatabase()
    expect(await idbGet(deviceDb, DEVICE_STORES.deviceSettings, V0_MIGRATED_AT_KEY)).toBeUndefined()

    await resetClientStorageForTesting({ deleteDatabases: false, bootstrap: false })
    const result = await bootstrapClientStorage()
    expect(result.migration.migrated).toBe(true)
    const allBlobKeys = (await idbGetAll<{ key: string }>(await openBlobsDatabase(), BLOBS_STORES.files)).map(row => row.key)
    expect(allBlobKeys).toHaveLength(20)
    expect(await readLegacyIdb('localforage', 'keyvaluepairs')).toEqual([])
  })

  // ROOT CAUSE:
  //
  // The first version of the migrator joined the chat indexes of every account of the device into one profile,
  // and the chat sync no longer checked the account of a session. A device that two accounts used gave the chats
  // of one account to the other account.
  //
  // The migrator now gives each account its own profile.
  it('gives each account that has chats its own profile', async () => {
    await seedLegacyIdb('keyval-store', 'keyval', [
      [v0LocalKey('chat/index/local'), chatIndex('local', 'char-1', { 'sess-local': 10 })],
      [v0LocalKey('chat/index/acct-old'), chatIndex('acct-old', 'char-1', { 'sess-old': 20 })],
      [v0LocalKey('chat/index/acct-recent'), chatIndex('acct-recent', 'char-1', { 'sess-recent': 30 })],
      [v0LocalKey('chat/sessions/sess-local'), sessionRecord('sess-local', 'char-1')],
      [v0LocalKey('chat/sessions/sess-old'), sessionRecord('sess-old', 'char-1')],
      [v0LocalKey('chat/sessions/sess-recent'), sessionRecord('sess-recent', 'char-1')],
      [v0LocalKey('chat/tombstones/acct-old'), ['cloud-chat-old']],
      [v0LocalKey('chat/tombstones/acct-recent'), ['cloud-chat-recent']],
      [v0LocalKey('card-wakes/local'), { entries: [{ sessionId: 'sess-local', messageId: 'm1', partId: 'p1', kind: 'timer', at: 1 }] }],
      [v0LocalKey('card-wakes/acct-recent'), { entries: [{ sessionId: 'sess-recent', messageId: 'm2', partId: 'p2', kind: 'timer', at: 2 }] }],
      [v0LocalKey('card-wakes/acct-old'), { entries: [{ sessionId: 'sess-old', messageId: 'm3', partId: 'p3', kind: 'timer', at: 3 }] }],
      [v0LocalKey('document-sync/character-cards/acct-old'), { documents: { 'char-1': {} } }],
      [v0LocalKey('document-sync/character-cards/acct-recent'), { documents: { 'char-1': {} } }],
      [v0LocalKey('document-sync-accounts/character-cards'), ['acct-old', 'acct-recent']],
    ])
    await seedLegacyIdb('airi-recipe-storage', 'records', [
      ['recipe-1:local', { value: 'from-local', version: 1, updatedAt: 5 }],
      ['recipe-1:acct-recent', { value: 'from-recent', version: 1, updatedAt: 9 }],
      ['recipe-1:acct-old', { value: 'from-old', version: 1, updatedAt: 7 }],
    ])

    const result = await bootstrapClientStorage()

    // The account that used the device last keeps the initial profile, with the cards and settings of the device.
    expect(result.profile.boundAccountId).toBe('acct-recent')
    expect(result.migration.separatedAccountIds).toEqual(['acct-old'])
    const initialIndex = await chatSessionsRepo.getIndex(PROFILE_CHAT_SCOPE_ID)
    expect(Object.keys(initialIndex?.characters['char-1'].sessions ?? {}).sort()).toEqual(['sess-local', 'sess-recent'])
    expect(await chatSessionsRepo.getSession('sess-old')).toBeFalsy()
    expect(await chatSessionsRepo.getTombstones('acct-recent')).toEqual(['cloud-chat-recent'])
    expect(await chatSessionsRepo.getTombstones('acct-old')).toEqual([])
    const initialWakes = await storage.getItemRaw<{ entries: Array<{ sessionId: string }> }>(`local:card-wakes/${PROFILE_CHAT_SCOPE_ID}`)
    expect(initialWakes?.entries.map(entry => entry.sessionId).sort()).toEqual(['sess-local', 'sess-recent'])
    expect(await storage.getItemRaw(`recipe-storage:recipe-1:${PROFILE_CHAT_SCOPE_ID}`)).toMatchObject({ value: 'from-recent' })
    expect(await storage.getItemRaw('local:document-sync/character-cards/acct-recent')).toBeTruthy()
    expect(await storage.getItemRaw('local:document-sync-accounts/character-cards')).toEqual(['acct-recent'])

    // The other account has a profile of its own. It holds the chats of that account only.
    const otherProfile = listLocalProfiles().find(profile => profile.boundAccountId === 'acct-old')
    expect(otherProfile).toBeTruthy()
    expect(otherProfile?.id).not.toBe(result.profile.id)
    expect(listLocalProfiles()).toHaveLength(2)
    const otherStorage = createStorageForProfile(otherProfile!.id)
    const otherIndex = await otherStorage.getItemRaw<{ userId: string, characters: Record<string, { sessions: Record<string, unknown> }> }>(`local:chat/index/${PROFILE_CHAT_SCOPE_ID}`)
    expect(otherIndex?.userId).toBe(PROFILE_CHAT_SCOPE_ID)
    expect(Object.keys(otherIndex?.characters['char-1'].sessions ?? {})).toEqual(['sess-old'])
    expect(await otherStorage.getItemRaw('local:chat/sessions/sess-old')).toBeTruthy()
    expect(await otherStorage.getItemRaw('local:chat/sessions/sess-recent')).toBeNull()
    expect(await otherStorage.getItemRaw('local:chat/sessions/sess-local')).toBeNull()
    expect(await otherStorage.getItemRaw('local:chat/tombstones/acct-old')).toEqual(['cloud-chat-old'])
    expect(await otherStorage.getItemRaw<{ entries: Array<{ sessionId: string }> }>(`local:card-wakes/${PROFILE_CHAT_SCOPE_ID}`))
      .toMatchObject({ entries: [{ sessionId: 'sess-old' }] })
    expect(await otherStorage.getItemRaw(`recipe-storage:recipe-1:${PROFILE_CHAT_SCOPE_ID}`)).toMatchObject({ value: 'from-old' })
    // The profile of the other account starts without cards. A sync state would report each card as deleted here.
    expect(await otherStorage.getItemRaw('local:document-sync/character-cards/acct-old')).toBeNull()
  })

  it('creates no second profile for an account when the move runs again', async () => {
    const seed = async () => seedLegacyIdb('keyval-store', 'keyval', [
      [v0LocalKey('chat/index/acct-old'), chatIndex('acct-old', 'char-1', { 'sess-old': 20 })],
      [v0LocalKey('chat/index/acct-recent'), chatIndex('acct-recent', 'char-1', { 'sess-recent': 30 })],
    ])
    await seed()
    const first = await bootstrapClientStorage()

    // A run that stopped before it wrote the marker runs again at the next start.
    const deviceDb = await openDeviceDatabase()
    await idbDelete(deviceDb, DEVICE_STORES.deviceSettings, V0_MIGRATED_AT_KEY)
    await resetClientStorageForTesting({ deleteDatabases: false, bootstrap: false })
    const second = await bootstrapClientStorage()

    expect(second.migration.migrated).toBe(true)
    expect(second.profile.id).toBe(first.profile.id)
    expect(second.profile.boundAccountId).toBe('acct-recent')
    expect(listLocalProfiles().filter(profile => profile.boundAccountId === 'acct-old')).toHaveLength(1)
    expect(listLocalProfiles()).toHaveLength(2)
  })

  it('removes the kept records of v0 on request, and does not move them again', async () => {
    localStorage.setItem('settings/live2d/render-scale', '2')
    localStorage.setItem('airi-cards', JSON.stringify([['char-1', { name: 'Iru', version: '1.0' }]]))
    localStorage.setItem('auth/v1/token', 'keep-oidc-token')
    localStorage.setItem('settings/language', 'zh-Hans')
    await seedLegacyIdb('keyval-store', 'keyval', [
      [v0LocalKey('chat/index/local'), chatIndex('local', 'char-1', { 'sess-local': 10 })],
    ])
    await seedLegacyIdb('airi-memory', 'entries', [
      ['mem-1', { id: 'mem-1', description: 'Likes tea', body: 'Oolong', updatedAt: 1 }],
    ])
    await bootstrapClientStorage()

    await purgeLegacyV0Storage()

    expect(localStorage.getItem('airi-cards')).toBeNull()
    expect(localStorage.getItem('settings/live2d/render-scale')).toBeNull()
    expect(localStorage.getItem('auth/v1/token')).toBe('keep-oidc-token')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('zh-Hans')
    const databases = (await indexedDB.databases()).map(database => database.name)
    expect(databases).not.toContain('keyval-store')
    expect(databases).not.toContain('airi-memory')

    await resetClientStorageForTesting({ deleteDatabases: false, bootstrap: false })
    const again = await bootstrapClientStorage()
    expect(again.migration.migrated).toBe(false)
  })

  // ROOT CAUSE:
  //
  // The start read the registry in one transaction and created the initial profile in another. Two windows that
  // started on a new device at the same moment each created a profile. The v0 records then moved into one profile
  // while the device opened the other.
  //
  // The start now reads the registry and creates the profile in one write transaction.
  it('creates one initial profile when two starts read an empty registry at the same moment', async () => {
    const [first, second] = await Promise.all([hydrateProfilesFromDevice(), hydrateProfilesFromDevice()])

    const deviceDb = await openDeviceDatabase()
    const rows = await idbGetAll<{ id: string }>(deviceDb, DEVICE_STORES.profiles)
    expect(rows).toHaveLength(1)
    expect(first.id).toBe(rows[0].id)
    expect(second.id).toBe(rows[0].id)
  })

  it('indexes profile settings by namespace and dirty flag, supports tombstones, and deletes non-active profile DBs cleanly', async () => {
    await bootstrapClientStorage()
    // The settings of the language picker and of the Discord module, declared as those features declare them.
    defineProfileSetting('app', 'language', { syncGroup: 'preferences', mirror: 'settings/language' })
    defineProfileSetting('discord', 'token', { syncGroup: 'providers', secret: true })

    const rec = setProfileSettingValue('app.language', 'ja')
    setProfileSettingValue('discord.token', 'tok-secret')
    await flushAllClientStorage()

    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('ja')

    const prefRows = await listProfileSettingsByNamespace('app')
    expect(prefRows.some(row => row.key === 'app.language' && row.value === 'ja')).toBe(true)

    const dirtyProviders = await listDirtyProfileSettings('providers')
    expect(dirtyProviders.some(row => row.key === 'discord.token' && row.secret)).toBe(true)

    ackSyncedProfileSetting('app.language', 7, rec.updatedAt)
    await flushAllClientStorage()
    expect(getProfileSettingRecord('app.language')?.revision).toBe(7)
    expect(getProfileSettingRecord('app.language')?.dirty).toBe(0)

    applyRemoteProfileSetting({
      key: 'app.language',
      namespace: 'preferences',
      value: 'en',
      revision: 8,
      dirty: 0,
      syncGroup: 'preferences',
      secret: false,
      updatedAt: Date.now(),
      deletedAt: null,
    })
    expect(getProfileSettingValue('app.language')).toBe('en')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('en')

    softDeleteProfileSetting('discord.token')
    await flushAllClientStorage()
    expect(getProfileSettingValue('discord.token')).toBeUndefined()

    // Non-active profile DB can be opened and deleted without handle deadlocks.
    const second = await createLocalProfile({ name: 'Work' })
    const secondDb = await openProfileDatabase(second.id)
    await idbPut(secondDb, PROFILE_STORES.syncMeta, { key: 'probe', value: 1 })
    expect(await deleteLocalProfile(second.id)).toBe(true)
    expect(await deleteLocalProfile(getBootLocalProfile().id)).toBe(false)
  })
})
