import type { StickerFrequency } from '@proj-airi/core-agent'

import type { StickerEntry } from '../../types/sticker'

import { useCrossWindowChannel } from '@proj-airi/stage-shared/composables'
import { settingsSearchItemKey } from '@proj-airi/stage-shared/settings-search'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { chatStickers } from '../../assets/stickers'
import { stickersRepo } from '../../database/repos/stickers.repo'
import { StickerValidationError, validateStickerImage, validateStickerMetadata } from '../../libs/stickers/import'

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

/**
 * The percentage that the settings store for each frequency. Account sync shares the setting with clients that draw lots
 * by this percentage, so the stored format stays a percentage.
 */
const STORED_PERCENT: Record<StickerFrequency, number> = { low: 25, medium: 50, high: 75 }

/**
 * Reads a stored percentage. The settings can also hold 100, which other clients offer.
 *
 * @example
 * frequencyOfPercent(100)
 * // => 'high'
 */
function frequencyOfPercent(stored: unknown): StickerFrequency {
  const percent = Number(stored)
  if (percent <= STORED_PERCENT.low)
    return 'low'
  return percent > STORED_PERCENT.medium ? 'high' : 'medium'
}

/** IndexedDB owns the library. Broadcasts invalidate snapshots without sending image bytes between windows. */
export const useStickersStore = defineStore('stickers', () => {
  const enabled = useProfileSetting('stickers.enabled', false)
  const frequency = useProfileSetting<StickerFrequency>('stickers.frequency', 'medium', {
    deserialize: frequencyOfPercent,
    serialize: value => STORED_PERCENT[value],
  })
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
      ...overrides.value.filter(entry => entry.id.startsWith('custom-')),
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

  /** Runs the reads in order, so a slow read cannot replace the result of a later one. */
  function enqueueRead(read: () => Promise<void>) {
    pendingLoad = pendingLoad.catch(() => {}).then(async () => {
      try {
        await read()
      }
      catch (cause) {
        error.value = true
        throw cause
      }
    })
    return pendingLoad
  }

  /** Every awaited read includes persisted edits. Web Locks serialize writes from different renderer windows. */
  function load() {
    return enqueueRead(async () => {
      const { records, images } = await stickersRepo.read()
      if (disposed)
        return
      for (const image of images) {
        if (!customArtwork.value[image.id])
          customArtwork.value[image.id] = URL.createObjectURL(image.blob)
      }
      overrides.value = records
      error.value = false
    })
  }

  async function save(id: string, name: string, emotions: readonly string[], file?: File) {
    const metadata = validateStickerMetadata(name, emotions)
    if (file)
      await validateStickerImage(file)
    const entry = await navigator.locks.request('airi:sticker-library-write', async () => {
      const builtin = chatStickers.find(sticker => sticker.id === id)
      const stored = await stickersRepo.get(id)
      if ((stored?.deleted || (!stored && !builtin)) && !id.startsWith('custom-'))
        throw new StickerValidationError('missing')
      if (stored?.deleted)
        throw new StickerValidationError('missing')
      if (builtin && file)
        throw new StickerValidationError('format')
      const assetId = file ? `image-${crypto.randomUUID()}` : stored?.assetId ?? builtin?.id
      if (!assetId)
        throw new StickerValidationError('image')
      if (file)
        await stickersRepo.saveImage(assetId, file)
      const saved = { id, assetId, ...metadata, deleted: false }
      await stickersRepo.save(saved)
      return saved
    })
    await load()
    post({ id })
    return entry
  }

  async function add(file: File, name: string, emotions: readonly string[]) {
    const id = `custom-${crypto.randomUUID()}`
    return save(id, name, emotions, file)
  }

  async function remove(id: string) {
    await navigator.locks.request('airi:sticker-library-write', async () => {
      const entry = await stickersRepo.get(id) ?? entries.value.find(item => item.id === id)
      if (!entry)
        throw new StickerValidationError('missing')
      // Removing eligibility retains all image versions for history and already prepared requests.
      await stickersRepo.save({ ...entry, deleted: true })
    })
    await load()
    post({ id })
  }

  /** Reads the switch before the entries load. Copies the entries before the provider starts or the queue waits. */
  async function selectCatalogForReply() {
    if (!enabled.value)
      return undefined
    try {
      await enqueueRead(async () => {
        const records = await stickersRepo.readEntries()
        if (!disposed)
          overrides.value = records
      })
    }
    catch {
      // The reply goes out without stickers, because the text does not need them. The settings page shows `error`.
      return undefined
    }
    return libraryCatalog.value.map(sticker => ({ ...sticker }))
  }

  function resetState() {
    enabled.reset()
    frequency.reset()
  }

  watch(data, () => {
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
