import {
  ackSyncedProfileSetting,
  ANTI_FOUC_STORAGE_KEYS,
  applyRemoteProfileSetting,
  BLOBS_STORES,
  bootstrapClientStorage,
  createLocalProfile,
  deleteIndexedDatabaseByName,
  deleteLocalProfile,
  flushAllClientStorage,
  getBootLocalProfile,
  getDeviceSettingValue,
  getProfileSettingRecord,
  getProfileSettingValue,
  idbGet,
  idbPut,
  listDirtyProfileSettings,
  listProfileSettingsByNamespace,
  openBlobsDatabase,
  openProfileDatabase,
  PROFILE_STORES,
  readCachedCharactersMap,
  readCachedToolCards,
  resetClientStorageForTesting,
  setProfileSettingValue,
  softDeleteProfileSetting,
  UNIFIED_CHAT_INDEX_STORAGE_KEY,
} from '@proj-airi/stage-shared/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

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
      ['airi-local:document-sync-accounts/character-cards', ['acct-legacy-1']],
      ['airi-local:chat/index/local', {
        userId: 'local',
        characters: {
          'char-1': {
            activeSessionId: 'sess-local',
            sessions: { 'sess-local': { sessionId: 'sess-local', characterId: 'char-1', updatedAt: 10 } },
          },
        },
      }],
      ['airi-local:chat/index/acct-legacy-1', {
        userId: 'acct-legacy-1',
        characters: {
          'char-1': {
            activeSessionId: 'sess-cloud',
            sessions: { 'sess-cloud': { sessionId: 'sess-cloud', characterId: 'char-1', updatedAt: 20 } },
          },
        },
      }],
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
    expect(result.profile.id).toMatch(/^[0-9a-z]{12}$/)
    expect(result.profile.boundAccountId).toBe('acct-legacy-1')

    expect(getProfileSettingValue('preferences/language')).toBe('zh-Hans')
    expect(getProfileSettingValue('preferences/theme.hue')).toBe(180)
    expect(getProfileSettingValue('modelSettings/m1/live2d/scale')).toBe(1.4)
    expect(getProfileSettingValue('defaults/consciousness.reasoning')).toBe(true)
    expect(getProfileSettingValue('connections/artistry.provider')).toBe('replicate')
    expect(getDeviceSettingValue('render/live2d.render-scale')).toBe(2)
    expect(getDeviceSettingValue('integrations/factorio.server-port')).toBe(34197)

    // Characters & tool cards moved into profile-<id> object stores.
    expect(readCachedCharactersMap<{ name: string }>().get('char-1')?.name).toBe('Iru')
    expect(readCachedToolCards<{ key: string }>()).toHaveLength(1)

    // Legacy localStorage keys removed except anti-FOUC mirrors and OIDC auth tokens.
    expect(localStorage.getItem('airi-cards')).toBeNull()
    expect(localStorage.getItem('tool-cards/cards')).toBeNull()
    expect(localStorage.getItem('settings/live2d/render-scale')).toBeNull()
    expect(localStorage.getItem('auth/v1/token')).toBe('keep-oidc-token')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('zh-Hans')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.hue)).toBe('180')

    // Unified chat index merges local + account indexes inside profile-<id>.sync_meta.
    const profileDb = await openProfileDatabase(result.profile.id)
    const unified = await idbGet<{ key: string, value: { userId: string, characters: Record<string, { sessions: Record<string, unknown> }> } }>(
      profileDb,
      PROFILE_STORES.syncMeta,
      UNIFIED_CHAT_INDEX_STORAGE_KEY,
    )
    expect(unified?.value.userId).toBe('profile')
    expect(Object.keys(unified?.value.characters['char-1'].sessions ?? {}).sort()).toEqual(['sess-cloud', 'sess-local'])

    // Heavy binaries live in shared `blobs.files`, sticker metadata in `profile-<id>.assets_index`.
    const blobsDb = await openBlobsDatabase()
    expect(await idbGet(blobsDb, BLOBS_STORES.files, 'device:display-model-1')).toBeTruthy()
    expect(await idbGet(blobsDb, BLOBS_STORES.files, 'chat-assets:hash-1')).toBeTruthy()
    expect(await idbGet(blobsDb, BLOBS_STORES.files, 'stickers-images:st-1')).toBeTruthy()
    expect(await idbGet(profileDb, PROFILE_STORES.assetsIndex, 'stickers:entries:st-1')).toBeTruthy()
    expect(await idbGet(profileDb, PROFILE_STORES.memories, 'mem-1')).toBeTruthy()
  })

  it('indexes profile settings by namespace and dirty flag, supports tombstones, and deletes non-active profile DBs cleanly', async () => {
    await bootstrapClientStorage()

    const rec = setProfileSettingValue('preferences/language', 'ja')
    setProfileSettingValue('connections/discord.token', 'tok-secret')
    await flushAllClientStorage()

    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('ja')

    const prefRows = await listProfileSettingsByNamespace('preferences')
    expect(prefRows.some(row => row.key === 'preferences/language' && row.value === 'ja')).toBe(true)

    const dirtyProviders = await listDirtyProfileSettings('providers')
    expect(dirtyProviders.some(row => row.key === 'connections/discord.token' && row.secret)).toBe(true)

    ackSyncedProfileSetting('preferences/language', 7, rec.updatedAt)
    await flushAllClientStorage()
    expect(getProfileSettingRecord('preferences/language')?.revision).toBe(7)
    expect(getProfileSettingRecord('preferences/language')?.dirty).toBe(0)

    applyRemoteProfileSetting({
      key: 'preferences/language',
      namespace: 'preferences',
      value: 'en',
      revision: 8,
      dirty: 0,
      syncGroup: 'preferences',
      secret: false,
      updatedAt: Date.now(),
      deletedAt: null,
    })
    expect(getProfileSettingValue('preferences/language')).toBe('en')
    expect(localStorage.getItem(ANTI_FOUC_STORAGE_KEYS.language)).toBe('en')

    softDeleteProfileSetting('connections/discord.token')
    await flushAllClientStorage()
    expect(getProfileSettingValue('connections/discord.token')).toBeUndefined()

    // Non-active profile DB can be opened and deleted without handle deadlocks.
    const second = await createLocalProfile({ name: 'Work' })
    const secondDb = await openProfileDatabase(second.id)
    await idbPut(secondDb, PROFILE_STORES.syncMeta, { key: 'probe', value: 1 })
    expect(await deleteLocalProfile(second.id)).toBe(true)
    expect(await deleteLocalProfile(getBootLocalProfile().id)).toBe(false)
  })
})
