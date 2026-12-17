import { errorMessageFrom } from '@moeru/std'
import { onScopeDispose } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import { DisplayModelFormat, useDisplayModelsStore } from '../stores/display-models'

/** Keep file contents and native graphics diagnostics out of user reports. */
export function useK2DErrorMessage() {
  const { t } = useI18n()
  return (error: unknown) => {
    const code = errorMessageFrom(error)
    if (code === 'K2D_STORAGE')
      return t('settings.model-select.k2d.storage')
    if (code === 'K2D_FILE_LIMIT')
      return t('settings.model-select.k2d.limit')
    if (code === 'K2D_WEBGPU' || code === 'WebGPU is required' || code === 'K2D_DEVICE_LOST')
      return t('settings.model-select.k2d.gpu')
    if (code?.startsWith('K2D_') && code !== 'K2D_PREVIEW')
      return t('settings.model-select.k2d.invalid')
    return t('settings.model-select.k2d.failed')
  }
}

/** Keep the current character visible when a saved model needs an unavailable GPU. */
export function useK2DAvailability() {
  const { t } = useI18n()
  return async () => {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null)
    if (!adapter)
      toast.error(t('settings.model-select.k2d.gpu'))
    return !!adapter
  }
}

/** The picker, library and web stage each own one cancellable import. */
export function useK2DImport(onImported: (id: string) => void) {
  const store = useDisplayModelsStore()
  const { t } = useI18n()
  const message = useK2DErrorMessage()
  let current: AbortController | undefined
  onScopeDispose(() => current?.abort())

  async function importFile(file: File) {
    if (!file.name.toLowerCase().endsWith('.k2d')) {
      toast.error(t('settings.model-select.k2d.invalid'))
      return
    }
    current?.abort()
    current = new AbortController()
    const { signal } = current
    const progress = toast.loading(t('settings.model-select.k2d.loading'))
    try {
      const model = await store.addDisplayModel(DisplayModelFormat.K2D, file, signal)
      if (!signal.aborted)
        onImported(model.id)
    }
    catch (error) {
      if (!signal.aborted)
        toast.error(message(error))
    }
    finally {
      toast.dismiss(progress)
    }
  }

  function dragOver(event: DragEvent) {
    if (event.dataTransfer?.types.includes('Files'))
      event.preventDefault()
  }

  function drop(event: DragEvent) {
    const files = event.dataTransfer?.files
    if (!files?.length)
      return
    event.preventDefault()
    if (files.length !== 1 || !files[0].name.toLowerCase().endsWith('.k2d')) {
      toast.error(t('settings.model-select.k2d.drop'))
      return
    }
    void importFile(files[0])
  }

  return { importFile, dragOver, drop }
}
