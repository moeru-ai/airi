import localforage from 'localforage'

import {
  bootstrapClientStorage,
  resetClientStorageForTesting,
} from '@proj-airi/stage-shared/storage'
import { prefixStorage } from 'unstorage'
import { afterEach, describe, expect, it } from 'vitest'

import { listRawItems, storage } from './storage'

// Releases before the unified 3-DB layout wrote these stores with localforage.
// The v0->v1 migrator copies them into `blobs` (`device`, `chat-assets`) and `profile-<id>` (`memory`, `recipes`).
const previousDevice = localforage.createInstance({ name: 'localforage', storeName: 'keyvaluepairs' })
const previousChatAssets = localforage.createInstance({ name: 'airi-chat-assets', storeName: 'assets' })
const previousMemory = localforage.createInstance({ name: 'airi-memory', storeName: 'entries' })
const previousRecipes = localforage.createInstance({ name: 'airi-recipes', storeName: 'recipes' })
const device = prefixStorage(storage, 'device')
const chatAssets = prefixStorage(storage, 'chat-assets')
const memory = prefixStorage(storage, 'memory')
const recipes = prefixStorage(storage, 'recipes')

/** One key of each record kind that the callers of the `device` mount write. */
const deviceKeys = [
  'display-model-V1StGXR8_Z5jdHi6B-myT',
  'transfer-task-display-model-V1StGXR8_Z5jdHi6B-myT',
  'bg-V1StGXR8_Z5jdHi6B-myT',
  'builtin:cozy-tea-corner',
  'image-journal-V1StGXR8_Z5jdHi6B-myT',
  'background-V1StGXR8_Z5jdHi6B-myT',
  'mmd-motion-V1StGXR8_Z5jdHi6B-myT',
]
const chatAssetKey = 'a'.repeat(64)
const memoryKey = '019a1f2e-7c3b-7d4e-9f10-123456789abc'
const recipeKey = 'user:V1StGXR8_Z5jdHi6B-myT'

function recordFor(key: string) {
  return { id: key, file: new File([`bytes of ${key}`], `${key}.bin`, { type: 'application/octet-stream' }), importedAt: 1 }
}

afterEach(async () => {
  await Promise.all(deviceKeys.map(key => previousDevice.removeItem(key)))
  await previousChatAssets.removeItem(chatAssetKey)
  await previousMemory.removeItem(memoryKey)
  await previousRecipes.removeItem(recipeKey)
  await resetClientStorageForTesting({ bootstrap: false })
})

describe('stores migrated from localforage', () => {
  it('migrates every legacy device, chat-asset, memory, and recipe record with identical bytes', async () => {
    await resetClientStorageForTesting({ bootstrap: false })
    for (const key of deviceKeys)
      await previousDevice.setItem(key, recordFor(key))
    await previousChatAssets.setItem(chatAssetKey, { blob: new Blob(['image']), mimeType: 'image/png', owners: ['a'] })
    const entry = { id: memoryKey, description: 'Nickname', body: 'Neko', persona: 'airi', updatedAt: 1 }
    const recipe = { id: recipeKey, recipe: { id: recipeKey, name: 'Music' }, order: 1, createdAt: 1, updatedAt: 1 }
    await previousMemory.setItem(memoryKey, entry)
    await previousRecipes.setItem(recipeKey, recipe)

    await bootstrapClientStorage()

    for (const key of deviceKeys) {
      const stored = await device.getItemRaw<ReturnType<typeof recordFor>>(key)
      expect(stored?.id).toBe(key)
      expect(stored?.file).toBeInstanceOf(File)
      expect(await stored?.file.text()).toBe(`bytes of ${key}`)
    }
    const listed = await listRawItems<ReturnType<typeof recordFor>>(device, 'display-model-')
    expect(listed.map(([key]) => key)).toContain('display-model-V1StGXR8_Z5jdHi6B-myT')
    expect((await listRawItems(device, 'builtin:')).map(([key]) => key)).toContain('builtin:cozy-tea-corner')

    const storedAsset = await chatAssets.getItemRaw<{ blob: Blob, owners: string[] }>(chatAssetKey)
    expect(await storedAsset?.blob.text()).toBe('image')
    expect(storedAsset?.owners).toEqual(['a'])

    expect(await listRawItems(memory, '')).toContainEqual([memoryKey, entry])
    expect(await listRawItems(recipes, '')).toContainEqual([recipeKey, recipe])
  })

  it('writes, lists, and removes raw File and Blob records in the 3-database layout', async () => {
    for (const key of deviceKeys)
      await device.setItemRaw(key, recordFor(key))

    for (const key of deviceKeys) {
      const stored = await device.getItemRaw<ReturnType<typeof recordFor>>(key)
      expect(await stored?.file.text()).toBe(`bytes of ${key}`)
    }

    await device.removeItem(deviceKeys[0])
    expect(await device.getItemRaw(deviceKeys[0])).toBeNull()
    expect(await device.getItemRaw(deviceKeys[1])).not.toBeNull()
  })
})
