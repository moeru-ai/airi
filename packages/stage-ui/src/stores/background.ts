import type { MarketSource } from '@proj-airi/server-sdk-shared/v2'

import type { AccountFilesChange } from './account-files'

import { BACKGROUND_LOCAL_ID_PREFIX } from '@proj-airi/server-sdk-shared/v2'
import { useCrossWindowChannel } from '@proj-airi/stage-shared/composables'
import { nanoid } from 'nanoid'
import { defineStore } from 'pinia'
import { prefixStorage } from 'unstorage'
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'

import cozyTeaCornerInPastelHuesUrl from '../assets/backgrounds/cozy-tea-corner-in-pastel-hues.avif'
import cuteStreamingRoomWithPastelDecorUrl from '../assets/backgrounds/cute-streaming-room-with-pastel-decor.avif'

import { listRawItems, storage } from '../database/storage'
import { ACCOUNT_FILES_CHANNEL, useAccountFilesStore } from './account-files'
import { useAiriCardStore } from './modules/airi-card'

/** A journal image that an earlier release stored under the `image-journal-` prefix. */
type ImageJournalRecord = Pick<BackgroundEntry, 'characterId' | 'blob'> & Partial<Pick<BackgroundEntry, 'title' | 'prompt' | 'createdAt'>>

const backgroundFiles = prefixStorage(storage, 'device')

export interface BackgroundEntry {
  id: string
  type: 'builtin' | 'scene' | 'journal' | 'selfie'
  characterId: string | null // null for shared
  title: string
  /** Missing while a background that another device added waits for its download. */
  blob?: Blob
  url?: string
  prompt?: string // only for journal
  remixId?: string // only for ComfyUI journal entries
  createdAt: number
  /** The account that the background came from, or that took it. Another account never takes or removes it. */
  accountOwnerId?: string
  /**
   * The SHA-256 of `blob` when it came from the account. Bytes of another checksum in the account download again.
   * Absent for a background that this device added, because the account holds these same bytes.
   */
  sha256?: string
  /** The market item that the background came from, as the account holds it. Absent for one that the user added. */
  market?: MarketSource
}

const BUILTIN_BACKGROUNDS = [
  {
    id: 'builtin:cozy-tea-corner',
    url: cozyTeaCornerInPastelHuesUrl,
    title: 'Cozy tea corner in pastel hues',
    titleKey: 'settings.pages.scene.gallery.builtin.cozy-tea-corner',
  },
  {
    id: 'builtin:cute-streaming-room',
    url: cuteStreamingRoomWithPastelDecorUrl,
    title: 'Cute streaming room with pastel decor',
    titleKey: 'settings.pages.scene.gallery.builtin.cute-streaming-room',
  },
]

// NOTICE:
// id is `background-entries` (not `background`) to avoid colliding with
// stage-layouts' `defineStore('background', ...)` — Pinia uses the string id
// as a global singleton key, so two stores with the same id resolve to
// whichever was registered first at runtime (TS cannot detect this since the
// shape is inferred per-module).
// Source: packages/stage-layouts/src/stores/background.ts.
// Removal condition: when this store is merged with stage-layouts' store, or
// the string id collision is enforced at the type level.
export const useBackgroundStore = defineStore('background-entries', () => {
  const STORAGE_PREFIX = BACKGROUND_LOCAL_ID_PREFIX
  const accountFiles = useAccountFilesStore()

  const entries = ref<Map<string, BackgroundEntry>>(new Map())
  const loading = ref(true)

  // Track object URLs to prevent leaks
  const blobRefs = new Map<string, any>()
  const backgroundUrls = reactive<Record<string, string | null>>({})

  /** The checksum of the bytes behind each object URL. New bytes of a market background get a new URL. */
  const urlVersions = new Map<string, string | undefined>()

  function ensureObjectUrl(id: string, blob: Blob, version?: string) {
    if (backgroundUrls[id] && urlVersions.get(id) === version)
      return backgroundUrls[id]
    if (backgroundUrls[id]) {
      URL.revokeObjectURL(backgroundUrls[id]!)
      delete backgroundUrls[id]
    }
    urlVersions.set(id, version)

    try {
      const url = URL.createObjectURL(blob)
      backgroundUrls[id] = url
      return url
    }
    catch (e) {
      console.error(`[BackgroundStore] Failed to create ObjectURL for ${id}`, e)
      return null
    }
  }

  onScopeDispose(() => {
    Object.values(backgroundUrls).forEach((url) => {
      if (url)
        URL.revokeObjectURL(url)
    })
    for (const key in backgroundUrls) {
      delete backgroundUrls[key]
    }
  })

  // Helper to fetch an asset as a blob
  async function fetchAssetAsBlob(url: string): Promise<Blob> {
    const res = await fetch(url)
    return await res.blob()
  }

  async function initializeStore() {
    if (loading.value && entries.value.size > 0)
      return // Already initializing

    loading.value = true
    try {
      const loadedEntries = new Map<string, BackgroundEntry>()

      // 1. Read existing backgrounds from IndexedDB
      const storedEntries = [
        ...await listRawItems<BackgroundEntry>(backgroundFiles, STORAGE_PREFIX),
        ...await listRawItems<BackgroundEntry>(backgroundFiles, 'builtin:'),
      ]
      for (const [key, val] of storedEntries) {
        const entry = { ...val, id: key }
        if (entry.blob instanceof Blob) {
          ensureObjectUrl(key, entry.blob, entry.sha256)
        }
        loadedEntries.set(key, entry)
      }

      // 2. Migration: check for legacy image-journal entries
      const legacyPrefix = 'image-journal-'
      const legacyEntriesToMigrate: BackgroundEntry[] = []
      const legacyKeysToDelete: string[] = []

      for (const [key, val] of await listRawItems<ImageJournalRecord>(backgroundFiles, legacyPrefix)) {
        legacyKeysToDelete.push(key)
        const newId = key.replace(legacyPrefix, STORAGE_PREFIX)

        if (!loadedEntries.has(newId)) {
          const migrated: BackgroundEntry = {
            id: newId,
            type: 'journal',
            characterId: val.characterId,
            title: val.title || 'Migrated Journal Image',
            blob: val.blob,
            prompt: val.prompt,
            createdAt: val.createdAt || Date.now(),
          }
          if (migrated.blob instanceof Blob) {
            ensureObjectUrl(newId, migrated.blob)
          }
          legacyEntriesToMigrate.push(migrated)
          loadedEntries.set(newId, migrated)
        }
      }

      for (const entry of legacyEntriesToMigrate) {
        await backgroundFiles.setItemRaw(entry.id, entry)
      }
      for (const key of legacyKeysToDelete) {
        await backgroundFiles.removeItem(key)
      }

      // 3. Seeding logic for defaults
      const hasAnyScenesOrBuiltins = Array.from(loadedEntries.values()).some((e) => {
        return e.type === 'scene' || e.type === 'builtin'
      })
      if (!hasAnyScenesOrBuiltins) {
        for (const builtin of BUILTIN_BACKGROUNDS) {
          try {
            const blob = await fetchAssetAsBlob(builtin.url)
            const entry: BackgroundEntry = {
              id: builtin.id,
              type: 'builtin',
              characterId: null,
              title: builtin.title,
              blob,
              createdAt: Date.now(),
            }
            ensureObjectUrl(entry.id, blob)
            await backgroundFiles.setItemRaw(entry.id, entry)
            loadedEntries.set(entry.id, entry)
          }
          catch (e) {
            console.error('[BackgroundStore] Failed to seed builtin:', builtin.id, e)
          }
        }
      }

      entries.value = loadedEntries

      fetchMissingBytes()

      // Reconciliation: Purge stale URLs from the reactive map and revoke them to prevent leaks
      Object.keys(backgroundUrls).forEach((id) => {
        if (!loadedEntries.has(id)) {
          const url = backgroundUrls[id]
          if (url) {
            URL.revokeObjectURL(url)
          }
          delete backgroundUrls[id]
        }
      })
    }
    catch (error) {
      console.error('[BackgroundStore] Initialization failed:', error)
    }
    finally {
      loading.value = false
    }
  }

  /**
   * A background that another device or the market added arrives without its bytes. They download now, and the change
   * message of the download reads the store again. Without an account, nothing downloads, so the account watch below
   * asks again once the account is ready.
   */
  function fetchMissingBytes() {
    for (const entry of entries.value.values()) {
      if (!(entry.blob instanceof Blob))
        void accountFiles.fetchBytes('background', entry.id)
    }
  }

  // At startup the store reads its entries before the session and the flags are ready.
  watch(() => accountFiles.ownerId, (ownerId) => {
    if (ownerId)
      fetchMissingBytes()
  })

  // Cross-window synchronization
  const { data: syncSignal, post: broadcastSync } = useCrossWindowChannel<number>('airi:background-sync')

  watch(syncSignal, () => {
    initializeStore()
  })

  // The account sync added, renamed, or removed a background, or its bytes arrived.
  const { data: accountFilesChange } = useCrossWindowChannel<AccountFilesChange>(ACCOUNT_FILES_CHANNEL)
  watch(accountFilesChange, (change) => {
    if (change?.kind === 'background')
      initializeStore()
  })

  async function sync() {
    broadcastSync(Date.now())
  }

  // Auto-init once
  initializeStore()

  // Find the active background URL for the current character
  const activeBackgroundUrl = computed(() => {
    const airiCardStore = useAiriCardStore()
    if (!airiCardStore.activeCard)
      return null
    const bgId = airiCardStore.activeCard.extensions?.airi?.modules?.activeBackgroundId
    if (!bgId || bgId === 'none') {
      return null
    }

    // Normalize prefix just in case they stored 'image-journal-xyz'
    let lookupId = bgId
    if (bgId.startsWith('image-journal-')) {
      lookupId = bgId.replace('image-journal-', STORAGE_PREFIX)
    }

    // Return the reactive URL from our map if it exists and the entry is still valid
    const entryExists = entries.value.has(lookupId)
    const url = backgroundUrls[lookupId] ?? null

    // NOTICE: We gate the return on entry existence to ensure deleted backgrounds
    // (removed from other windows) do not keep rendering via a stale cached URL.
    if (url && entryExists) {
      return url
    }

    const entry = entries.value.get(lookupId)
    if (!entry) {
      console.warn(`[BackgroundStore] activeBackgroundUrl: No entry or URL found for ID "${lookupId}"`)
      return null
    }

    return null // Should have been caught by backgroundUrls check above if entry is valid
  })

  const getCharacterBackgrounds = computed(() => (characterId?: string) => {
    const list = Array.from(entries.value.values()).filter((e) => {
      // Shared (builtin/scene) or Journal/Selfie for specific character
      return e.type === 'scene' || e.type === 'builtin' || ((e.type === 'journal' || e.type === 'selfie') && characterId && e.characterId === characterId)
    })
    return list.map(e => ({
      ...e,
      url: backgroundUrls[e.id] ?? null,
      /** The i18n key of the title of a built-in background. The database keeps its English title. */
      titleKey: BUILTIN_BACKGROUNDS.find(builtin => builtin.id === e.id)?.titleKey,
    })).sort((a, b) => b.createdAt - a.createdAt)
  })

  // List of available backgrounds for the current character
  const availableBackgrounds = computed(() => {
    const airiCardStore = useAiriCardStore()
    return getCharacterBackgrounds.value(airiCardStore.activeCardId)
  })

  const getCharacterJournalEntries = computed(() => (characterId?: string) => {
    return Array.from(entries.value.values()).filter((e) => {
      return (e.type === 'journal' || e.type === 'selfie') && characterId && e.characterId === characterId
    }).map(e => ({
      ...e,
      url: backgroundUrls[e.id] ?? null,
    })).sort((a, b) => b.createdAt - a.createdAt)
  })

  // The 'journal' store functionality needs to access just the journal entries for the active char
  const journalEntries = computed(() => {
    const airiCardStore = useAiriCardStore()
    return getCharacterJournalEntries.value(airiCardStore.activeCardId)
  })

  async function addBackground(
    type: 'scene' | 'journal' | 'selfie',
    blob: Blob,
    title: string,
    prompt?: string,
    characterId?: string | null,
    remixId?: string,
  ) {
    const airiCardStore = useAiriCardStore()
    const id = `${STORAGE_PREFIX}${nanoid()}`

    // Default to active card if journal and no charId provided
    const resolvedCharacterId = characterId !== undefined
      ? characterId
      : ((type === 'journal' || type === 'selfie') ? airiCardStore.activeCardId : null)

    const entry: BackgroundEntry = {
      id,
      type,
      characterId: resolvedCharacterId,
      title: title.trim() || 'Untitled Background',
      blob,
      prompt,
      remixId,
      createdAt: Date.now(),
    }

    try {
      await backgroundFiles.setItemRaw(id, entry)
      ensureObjectUrl(id, blob)

      const nextEntries = new Map(entries.value)
      nextEntries.set(id, entry)
      entries.value = nextEntries

      initializeStore()
      await sync()
      return id
    }
    catch (error) {
      console.error('[BackgroundStore] Failed to save entry:', error)
      throw error
    }
  }

  async function removeBackground(id: string) {
    try {
      // The account deletes its copy on the next sync. A missing background is never taken as a deletion.
      await accountFiles.recordDeletion('background', id)
      await backgroundFiles.removeItem(id)

      const nextEntries = new Map(entries.value)
      nextEntries.delete(id)
      entries.value = nextEntries

      const blobRef = blobRefs.get(id)
      if (blobRef)
        blobRef.value = undefined
      blobRefs.delete(id)
      const url = backgroundUrls[id]
      if (url) {
        URL.revokeObjectURL(url)
      }
      delete backgroundUrls[id]
      broadcastSync(Date.now())
    }
    catch (error) {
      console.error('[BackgroundStore] Failed to remove entry:', error)
      throw error
    }
  }

  const journalRecentEntries = computed(() => {
    return journalEntries.value.slice(0, 5)
  })

  return {
    entries,
    loading,
    availableBackgrounds,
    getCharacterBackgrounds,
    journalEntries,
    getCharacterJournalEntries,
    activeBackgroundUrl,
    journalRecentEntries,
    addBackground,
    removeBackground,
    getBackgroundUrl: (id: string) => backgroundUrls[id] ?? null,
    initializeStore,
  }
})
