import type { AccountFilesChange } from '../../libs/account-sync/file-changes'
import type { StickerEntry } from '../../types/sticker'

import { useCrossWindowChannel } from '@proj-airi/stage-shared/composables'
import { settingsSearchItemKey } from '@proj-airi/stage-shared/settings-search'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { chatStickers } from '../../assets/stickers'
import { recordAccountFileDeletion } from '../../database/repos/account-files.repo'
import { STICKER_WRITE_LOCK, stickersRepo } from '../../database/repos/stickers.repo'
import { ACCOUNT_FILES_CHANNEL } from '../../libs/account-sync/file-changes'
import { StickerValidationError, validateStickerImage, validateStickerMetadata } from '../../libs/stickers/import'
import { useAccountFilesStore } from '../account-files'
import { CUSTOM_STICKER_PREFIX } from '../account-files/stickers'

// The settings that this module reads and writes.
defineProfileSetting('stickers', 'enabled', { syncGroup: 'preferences' })
defineProfileSetting('stickers', 'frequency', { syncGroup: 'preferences' })

/** The marker of a sticker's row in settings. The page and the settings search share it. */
export function stickerSearchKey(id: string) {
  return settingsSearchItemKey('sticker', id)
}

/** The name that settings shows for a sticker: the translated name of a bundled sticker, or the name that its owner gave. */
export function stickerDisplayName(entry: StickerEntry, t: (key: string) => string, assetId = entry.id) {
  const bundled = chatStickers.find(sticker => sticker.id === assetId)
  if (!bundled || entry.name !== bundled.description)
    return entry.name

  switch (bundled.id) {
    case 'airi-happy':
      return t('settings.pages.modules.stickers.artwork.airi-happy')
    case 'airi-sad':
      return t('settings.pages.modules.stickers.artwork.airi-sad')
    case 'airi-confused':
      return t('settings.pages.modules.stickers.artwork.airi-confused')
    case 'airi-surprised':
      return t('settings.pages.modules.stickers.artwork.airi-surprised')
    case 'airi-thanks':
      return t('settings.pages.modules.stickers.artwork.airi-thanks')
    case 'airi-celebrate':
      return t('settings.pages.modules.stickers.artwork.airi-celebrate')
    case 'airi-angry':
      return t('settings.pages.modules.stickers.artwork.airi-angry')
    case 'airi-tired':
      return t('settings.pages.modules.stickers.artwork.airi-tired')
    case 'airi-affectionate':
      return t('settings.pages.modules.stickers.artwork.airi-affectionate')
    case 'airi-awkward':
      return t('settings.pages.modules.stickers.artwork.airi-awkward')
    case 'airi-agree':
      return t('settings.pages.modules.stickers.artwork.airi-agree')
    case 'airi-disagree':
      return t('settings.pages.modules.stickers.artwork.airi-disagree')
  }
}

/** IndexedDB owns the library. Broadcasts invalidate snapshots without sending image bytes between windows. */
export const useStickersStore = defineStore('stickers', () => {
  const enabled = useProfileSetting('stickers.enabled', false)
  const frequency = useProfileSetting('stickers.frequency', 50)
  const overrides = ref<StickerEntry[]>([])
  const customArtwork = ref<Record<string, string>>({})
  const error = ref(false)
  const { data, post } = useCrossWindowChannel<{ id: string }>('airi:sticker-library')
  let disposed = false
  let pendingLoad = Promise.resolve()

  const entries = computed<StickerEntry[]>(() => {
    const records = new Map(overrides.value.map(entry => [entry.id, entry]))
    return [
      ...chatStickers.map(sticker => records.get(sticker.id) ?? {
        id: sticker.id,
        assetId: sticker.id,
        name: sticker.description,
        emotions: [...sticker.emotions],
        deleted: false,
      }),
      ...overrides.value.filter(entry => entry.id.startsWith(CUSTOM_STICKER_PREFIX)),
    ].filter(entry => !entry.deleted)
  })
  const artwork = computed<Record<string, string>>(() => ({
    ...Object.fromEntries(chatStickers.map(sticker => [sticker.id, sticker.src])),
    ...customArtwork.value,
  }))
  const libraryCatalog = computed(() => entries.value.map(entry => ({
    id: entry.assetId,
    description: `${entry.name}. Emotions: ${entry.emotions.join(', ')}.`,
  })))
  const catalog = computed(() => enabled.value ? libraryCatalog.value : undefined)

  /** Every awaited read includes persisted edits. Web Locks serialize writes from different renderer windows. */
  function load() {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      try {
        const { records, images } = await stickersRepo.read()
        if (disposed)
          return
        for (const image of images) {
          if (!customArtwork.value[image.id])
            customArtwork.value[image.id] = URL.createObjectURL(image.blob)
        }
        overrides.value = records
        error.value = false
        // A sticker that another device added arrives without its image. It downloads now, and the change message of
        // the download loads the library again.
        const stored = new Set(images.map(image => image.id))
        for (const entry of records) {
          if (entry.id.startsWith(CUSTOM_STICKER_PREFIX) && !entry.deleted && !stored.has(entry.assetId))
            void useAccountFilesStore().fetchBytes('sticker', entry.assetId)
        }
      }
      catch (cause) {
        error.value = true
        throw cause
      }
    })
    return pendingLoad
  }

  async function save(id: string, name: string, emotions: readonly string[], file?: File) {
    const metadata = validateStickerMetadata(name, emotions)
    if (file)
      await validateStickerImage(file)
    const entry = await navigator.locks.request(STICKER_WRITE_LOCK, async () => {
      const builtin = chatStickers.find(sticker => sticker.id === id)
      const stored = await stickersRepo.get(id)
      if ((stored?.deleted || (!stored && !builtin)) && !id.startsWith(CUSTOM_STICKER_PREFIX))
        throw new StickerValidationError('missing')
      if (stored?.deleted)
        throw new StickerValidationError('missing')
      if (builtin && file)
        throw new StickerValidationError('format')
      const assetId = file ? `image-${crypto.randomUUID()}` : stored?.assetId ?? builtin?.id
      if (!assetId)
        throw new StickerValidationError('image')
      if (file) {
        await stickersRepo.saveImage(assetId, file)
        // The account drops the replaced image after it holds the new one, see `stickerFileAdapter.markUploaded`.
        // The device keeps the old image for the replies that showed it.
        if (stored && id.startsWith(CUSTOM_STICKER_PREFIX)) {
          await stickersRepo.setRetired(assetId, [stored.assetId, ...await stickersRepo.getRetired(stored.assetId)])
          await stickersRepo.setRetired(stored.assetId, [])
        }
      }
      const saved = { id, assetId, ...metadata, deleted: false }
      await stickersRepo.save(saved)
      return saved
    })
    await load()
    post({ id })
    return entry
  }

  async function add(file: File, name: string, emotions: readonly string[]) {
    const id = `${CUSTOM_STICKER_PREFIX}${crypto.randomUUID()}`
    return save(id, name, emotions, file)
  }

  async function remove(id: string) {
    await navigator.locks.request(STICKER_WRITE_LOCK, async () => {
      const entry = await stickersRepo.get(id) ?? entries.value.find(item => item.id === id)
      if (!entry)
        throw new StickerValidationError('missing')
      // The account deletes its copies on the next sync: the shown image and the versions that it replaced.
      // A missing sticker is never taken as a deletion.
      if (id.startsWith(CUSTOM_STICKER_PREFIX)) {
        for (const assetId of [entry.assetId, ...await stickersRepo.getRetired(entry.assetId)])
          await recordAccountFileDeletion({ kind: 'sticker', localId: assetId })
        await stickersRepo.setRetired(entry.assetId, [])
      }
      // Removing eligibility retains all image versions for history and already prepared requests.
      await stickersRepo.save({ ...entry, deleted: true })
    })
    await load()
    post({ id })
  }

  /** Freeze eligibility before loading. Copy model metadata before provider startup or a queue wait. */
  async function selectCatalogForReply() {
    if (!enabled.value || (frequency.value < 100 && Math.random() * 100 >= frequency.value))
      return undefined
    await load()
    return libraryCatalog.value.map(sticker => ({ ...sticker }))
  }

  function resetState() {
    enabled.reset()
    frequency.reset()
  }

  watch(data, () => {
    void load().catch(() => {})
  })
  // The account sync added, changed, or removed a sticker, or its image arrived.
  const { data: accountFilesChange } = useCrossWindowChannel<AccountFilesChange>(ACCOUNT_FILES_CHANNEL)
  watch(accountFilesChange, (change) => {
    if (change?.kind === 'sticker')
      void load().catch(() => {})
  })
  void load().catch(() => {})
  onScopeDispose(() => {
    disposed = true
    for (const src of Object.values(customArtwork.value))
      URL.revokeObjectURL(src)
  })
  return { enabled, frequency, entries, artwork, catalog, error, load, add, save, remove, selectCatalogForReply, resetState }
})
