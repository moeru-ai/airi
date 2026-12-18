import type { AccountFilesChange } from '../libs/account-sync/file-changes'

import { useBroadcastChannel } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, onScopeDispose, shallowRef, watch } from 'vue'

import { displayModelPreviewsRepo } from '../database/repos/display-model-previews.repo'
import { ACCOUNT_FILES_CHANNEL } from '../libs/account-sync/file-changes'
import { useAccountFilesStore } from './account-files'
import { useDisplayModelCloudStore } from './display-model-cloud'
import { useDisplayModelsStore } from './display-models'

/**
 * The preview images of the display models that only the account holds, as object URLs by model id.
 *
 * Use when:
 * - A model list shows a model that has no local copy on this device.
 *
 * The device that holds a model uploads its preview as an account file. This store reads the stored previews, and
 * downloads a missing one once per account change. A model with a local copy uses the preview of its own record.
 */
export const useDisplayModelPreviewsStore = defineStore('display-model-previews', () => {
  const displayModels = useDisplayModelsStore()
  const cloud = useDisplayModelCloudStore()
  const accountFiles = useAccountFilesStore()

  /** A preview never changes under one model id, so an object URL stays valid until its model leaves the list. */
  const previews = shallowRef<Record<string, string>>({})
  /** The previews that this window already asked the account for, as `owner\nid`. A new file of the kind clears it. */
  const requested = new Set<string>()
  let generation = 0

  const cloudOnlyIds = computed(() => displayModels.cloudOnlyModels.map(model => model.id))

  async function readPreview(ownerId: string, id: string): Promise<Blob | undefined> {
    const stored = await displayModelPreviewsRepo.get(id)
    if (stored && stored.accountOwnerId !== ownerId)
      return undefined
    if (stored?.file)
      return stored.file
    const key = `${ownerId}\n${id}`
    if (requested.has(key))
      return undefined
    requested.add(key)
    return await accountFiles.fetchBytes('display-model-preview', id)
  }

  async function load() {
    const run = ++generation
    const ownerId = cloud.ownerId
    const ids = ownerId ? cloudOnlyIds.value : []
    const current = previews.value
    const next: Record<string, string> = {}
    for (const id of ids) {
      if (current[id]) {
        next[id] = current[id]
        continue
      }
      const file = await readPreview(ownerId!, id).catch((err) => {
        console.error('[display-model-previews] failed to read a preview:', err)
        return undefined
      })
      // A later run replaces this one. Only the URLs that this run made are dropped.
      if (run !== generation) {
        for (const [nextId, url] of Object.entries(next)) {
          if (current[nextId] !== url)
            URL.revokeObjectURL(url)
        }
        return
      }
      if (file)
        next[id] = URL.createObjectURL(file)
    }
    for (const [id, url] of Object.entries(current)) {
      if (next[id] !== url)
        URL.revokeObjectURL(url)
    }
    previews.value = next
  }

  watch([() => cloud.ownerId, () => cloudOnlyIds.value.join('\n')], load, { immediate: true })

  // A preview arrived through the feed or a download of another window.
  const { data: filesChange } = useBroadcastChannel<AccountFilesChange, AccountFilesChange>({ name: ACCOUNT_FILES_CHANNEL })
  watch(filesChange, (change) => {
    if (change?.kind !== 'display-model-preview')
      return
    requested.clear()
    void load()
  })

  onScopeDispose(() => {
    generation++
    for (const url of Object.values(previews.value))
      URL.revokeObjectURL(url)
  })

  return { previews }
})
