import type { BackgroundOption } from '@proj-airi/stage-ui/components'
import type { AccountFilesChange } from '@proj-airi/stage-ui/stores/account-files'
import type { Ref, ShallowRef } from 'vue'

import { useCrossWindowChannel } from '@proj-airi/stage-shared/composables'
import { defineProfileSetting, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { listRawItems, storage } from '@proj-airi/stage-ui/database/storage'
import { ACCOUNT_FILES_CHANNEL, useAccountFilesStore } from '@proj-airi/stage-ui/stores/account-files'
import { BACKDROP_ID_PREFIX } from '@proj-airi/stage-ui/stores/account-files/backdrops'
import { useObjectUrl } from '@vueuse/core'
import { defineStore } from 'pinia'
import { prefixStorage } from 'unstorage'
import { computed, markRaw, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { DefaultBackgroundPreview, TransparentBackgroundPreview } from '../components/Backgrounds/default'

// The settings that this module reads and writes.
defineProfileSetting('theme', 'background.gallery-active', { syncGroup: 'preferences' })
defineProfileSetting('theme', 'background.gallery-options', { syncGroup: 'preferences' })
defineProfileSetting('theme', 'background.sampled-color', { syncGroup: 'preferences' })

const backgroundFiles = prefixStorage(storage, 'device')

export enum BackgroundKind {
  Wave = 'wave',
  Image = 'image',
  Transparent = 'transparent',
}

export interface BackgroundItem extends BackgroundOption {
  kind: BackgroundKind
  importedAt?: number
}

type PersistedBackgroundItem = Omit<BackgroundItem, 'file'> & {
  file?: Blob
  /** The account that the image came from, or that took it. Another account never takes or removes it. */
  accountOwnerId?: string
}

type BackgroundPreferenceRecord = Record<string, Pick<BackgroundOption, 'id' | 'blur'>>

export const useBackgroundStore = defineStore('background', () => {
  const { t } = useI18n()
  // TODO: STORAGE_PREFIX used with multiple less maintainable `key.startsWith(...)` calls that create complexity.
  const STORAGE_PREFIX = BACKDROP_ID_PREFIX
  const accountFiles = useAccountFilesStore()
  /** Preset labels follow the active language while their persisted IDs stay unchanged. */
  const presets = computed<BackgroundItem[]>(() => [
    {
      id: 'colorful-wave',
      label: t('stage.background-picker.presets.colorful-wave.label'),
      description: t('stage.background-picker.presets.colorful-wave.description'),
      kind: BackgroundKind.Wave,
      component: markRaw(DefaultBackgroundPreview),
    },
    {
      id: 'transparent',
      label: t('stage.background-picker.presets.transparent.label'),
      description: t('stage.background-picker.presets.transparent.description'),
      kind: BackgroundKind.Transparent,
      component: markRaw(TransparentBackgroundPreview),
    },
  ])

  const loading = ref(false)
  const galleryOptions = useProfileSetting<BackgroundPreferenceRecord>('theme.background.gallery-options', {})
  const galleryId = useProfileSetting<string>('theme.background.gallery-active', presets.value[0]?.id)
  const storedOptions = ref<BackgroundItem[]>([])

  const sampledColor = useProfileSetting<string>('theme.background.sampled-color', '')
  const selectedId = computed({
    get: () => galleryId.value,
    set: value => galleryId.value = value,
  })
  const options = computed(() => {
    const merged = [...presets.value, ...storedOptions.value].map((option) => {
      const stored = galleryOptions.value[option.id]
      if (!stored || stored.blur === undefined || option.blur === stored.blur)
        return option

      return {
        ...option,
        blur: stored.blur,
      }
    })

    return [...merged].sort((a, b) => (b.importedAt ?? 0) - (a.importedAt ?? 0))
  })
  const selectedOption = computed(() => options.value.find(option => option.id === selectedId.value) ?? options.value[0])

  const blobRefs = new Map<string, ShallowRef<Blob | undefined>>()
  const urlRefs = new Map<string, Readonly<Ref<string | undefined>>>()

  watch(options, (next) => {
    if (!next.some(option => option.id === selectedId.value))
      selectedId.value = next[0]?.id
  })

  function ensureObjectUrl(id: string, blob: Blob) {
    let blobRef = blobRefs.get(id)
    let urlRef = urlRefs.get(id)

    if (!blobRef || !urlRef) {
      blobRef = shallowRef<Blob | undefined>(blob)
      blobRefs.set(id, blobRef)
      urlRef = useObjectUrl(blobRef)
      urlRefs.set(id, urlRef)
    }

    if (blobRef.value !== blob)
      blobRef.value = blob

    return urlRef!.value!
  }

  onScopeDispose(() => {
    blobRefs.clear()
    urlRefs.clear()
  })

  async function migrateDataUrlToBlob(key: string, val: PersistedBackgroundItem, dataUrl: string) {
    try {
      const blob = await (await fetch(dataUrl)).blob()
      const objectUrl = ensureObjectUrl(key, blob)

      const existingIndex = storedOptions.value.findIndex(o => o.id === key)
      if (existingIndex >= 0) {
        const existing = storedOptions.value[existingIndex]
        storedOptions.value.splice(existingIndex, 1, {
          ...existing,
          src: objectUrl,
          file: undefined,
        })
      }

      const payload: PersistedBackgroundItem = {
        ...val,
        src: undefined,
        file: blob,
      }

      await backgroundFiles.setItemRaw<PersistedBackgroundItem>(key, payload)
    }
    catch (error) {
      console.error('Failed to migrate background data URL to Blob', error)
    }
  }

  function persistSelectionOptions(option: BackgroundItem) {
    const payload: Pick<BackgroundOption, 'id' | 'blur'> = {
      id: option.id,
      blur: option.blur ?? false,
    }

    galleryOptions.value = {
      ...galleryOptions.value,
      [option.id]: payload,
    }
  }

  function setSelection(option: BackgroundItem, color?: string) {
    selectedId.value = option.id
    if (color)
      sampledColor.value = color
  }

  async function applyPickerSelection(payload: { option: BackgroundOption, color?: string }) {
    const kind = payload.option.kind === BackgroundKind.Wave
      ? BackgroundKind.Wave
      : payload.option.kind === BackgroundKind.Transparent
        ? BackgroundKind.Transparent
        : payload.option.kind === BackgroundKind.Image
          ? BackgroundKind.Image
          : BackgroundKind.Image

    const selection: BackgroundItem = {
      ...payload.option,
      kind,
    }

    persistSelectionOptions(selection)

    const saved = await addOption(selection)
    setSelection(saved, payload.color)

    return saved
  }

  async function loadFromIndexedDb() {
    if (loading.value)
      return

    loading.value = true

    const stored: BackgroundItem[] = []
    try {
      for (const [key, val] of await listRawItems<PersistedBackgroundItem>(backgroundFiles, STORAGE_PREFIX)) {
        const storedBlob = val.file instanceof Blob ? val.file : undefined
        const storedSrc = typeof val.src === 'string' && val.src.length > 0 ? val.src : undefined

        if (storedBlob) {
          const objectUrl = ensureObjectUrl(key, storedBlob)
          stored.push({
            ...val,
            id: key,
            kind: BackgroundKind.Image,
            src: objectUrl,
            file: undefined,
            component: undefined,
            removable: true,
          })
          continue
        }

        if (storedSrc) {
          stored.push({
            ...val,
            id: key,
            kind: BackgroundKind.Image,
            src: storedSrc,
            file: undefined,
            component: undefined,
            removable: true,
          })

          if (storedSrc.startsWith('data:')) {
            setTimeout(() => {
              void migrateDataUrlToBlob(key, val, storedSrc)
            }, 0)
          }
        }
        else {
          // An image that another device added. It stays in the list, so a synced selection keeps pointing at it,
          // and its bytes download now. The change message of the download reads the gallery again.
          stored.push({
            ...val,
            id: key,
            kind: BackgroundKind.Image,
            src: undefined,
            file: undefined,
            component: undefined,
            removable: true,
          })
          void accountFiles.fetchBytes('backdrop', key)
        }
      }
    }
    catch (error) {
      console.error('Failed to load backgrounds from IndexedDB', error)
    }

    storedOptions.value = stored
    loading.value = false
  }

  void loadFromIndexedDb()

  // The account sync added, renamed, or removed an image, or its bytes arrived.
  const { data: accountFilesChange } = useCrossWindowChannel<AccountFilesChange>(ACCOUNT_FILES_CHANNEL)
  watch(accountFilesChange, (change) => {
    if (change?.kind === 'backdrop')
      void loadFromIndexedDb()
  })

  async function addOption(option: BackgroundItem): Promise<BackgroundItem> {
    const normalizedId = option.file ? (option.id.startsWith(STORAGE_PREFIX) ? option.id : `${STORAGE_PREFIX}${option.id}`) : option.id

    const hasUploadedFile = option.file instanceof Blob
    const storedBlob = hasUploadedFile ? option.file : undefined

    const src = storedBlob
      ? ensureObjectUrl(normalizedId, storedBlob)
      : option.src

    const normalizedOption: BackgroundItem = {
      ...option,
      id: normalizedId,
      kind: option.kind ?? BackgroundKind.Image,
      component: option.component ? markRaw(option.component) : option.component,
      src,
      importedAt: option.importedAt ?? Date.now(),
      blur: option.blur,
      file: undefined,
      removable: true,
    }

    const existingIndex = storedOptions.value.findIndex(o => o.id === normalizedId)
    if (existingIndex >= 0) {
      storedOptions.value.splice(existingIndex, 1, normalizedOption)
    }
    else if (normalizedId.startsWith(STORAGE_PREFIX)) {
      storedOptions.value = [...storedOptions.value, normalizedOption]
    }

    selectedId.value = normalizedId

    if (hasUploadedFile && storedBlob) {
      const payload: PersistedBackgroundItem = {
        ...normalizedOption,
        // ensure we store under prefix for consistency
        id: normalizedId.startsWith(STORAGE_PREFIX) ? normalizedId : `${STORAGE_PREFIX}${normalizedId}`,
        src: undefined,
        file: storedBlob,
        removable: true,
      }
      try {
        await backgroundFiles.setItemRaw<PersistedBackgroundItem>(payload.id, payload)
      }
      catch (error) {
        console.error('Failed to persist background', error)
      }
    }

    return normalizedOption
  }

  async function removeOption(optionId: string) {
    const optionIndex = options.value.findIndex(o => o.id === optionId)
    if (optionIndex === -1)
      return

    const option = options.value[optionIndex]

    // Remove from IndexedDB
    try {
      if (option.id.startsWith(STORAGE_PREFIX)) {
        // The account deletes its copy on the next sync. A missing image is never taken as a deletion.
        await accountFiles.recordDeletion('backdrop', option.id)
        await backgroundFiles.removeItem(option.id)
      }
    }
    catch (error) {
      console.error('Failed to remove background from storage', error)
    }

    const blobRef = blobRefs.get(optionId)
    if (blobRef)
      blobRef.value = undefined

    blobRefs.delete(optionId)
    urlRefs.delete(optionId)

    const storedIndex = storedOptions.value.findIndex(o => o.id === optionId)
    if (storedIndex >= 0)
      storedOptions.value.splice(storedIndex, 1)
    if (galleryOptions.value[optionId]) {
      const { [optionId]: _, ...rest } = galleryOptions.value
      galleryOptions.value = rest
    }

    // If selected, fallback to first available option
    if (selectedId.value === optionId)
      selectedId.value = options.value[0]?.id
  }

  function setSampledColor(color?: string) {
    if (color)
      sampledColor.value = color
  }

  return {
    options,
    selectedId,
    selectedOption,
    sampledColor,
    loading,
    loadFromIndexedDb,
    addOption,
    removeOption,
    setSelection,
    applyPickerSelection,
    setSampledColor,
  }
})
