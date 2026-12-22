import type { ExtensionDirectoryImportPlan } from '@proj-airi/stage-shared/plugin-host'

import { errorMessageFrom } from '@moeru/std'
import { usePluginHostInspectorStore } from '@proj-airi/stage-ui/stores/devtools/plugin-host-debug'
import { shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

/** The strings of the import belong to the developer page of the extension host, which shows the import. */

/**
 * The import of an Extension folder, for every page that offers it. `prepare` asks the host to check a folder that the
 * owner picks, and `plan` holds what the host found until the owner confirms or cancels. Only the desktop app has a host.
 */
export function useExtensionImport() {
  const store = usePluginHostInspectorStore()
  const { t } = useI18n()
  const plan = shallowRef<ExtensionDirectoryImportPlan>()

  async function prepare() {
    try {
      const result = await store.prepareDirectoryImport()
      if (result.status === 'ready')
        plan.value = result.plan
    }
    catch (error) {
      toast.error(errorMessageFrom(error) ?? t('settings.pages.system.sections.section.developer.sections.section.plugin-host.errors.prepare-import'))
    }
  }

  async function commit() {
    const current = plan.value
    if (!current)
      return
    try {
      await store.commitDirectoryImport({ planId: current.planId })
      plan.value = undefined
      toast.success(t('settings.pages.system.sections.section.developer.sections.section.plugin-host.import.imported', { extensionId: current.extensionId }))
    }
    catch (error) {
      toast.error(errorMessageFrom(error) ?? t('settings.pages.system.sections.section.developer.sections.section.plugin-host.errors.commit-import', { extensionId: current.extensionId }))
    }
  }

  async function cancel() {
    if (!plan.value)
      return
    try {
      await store.cancelDirectoryImport({ planId: plan.value.planId })
      plan.value = undefined
    }
    catch (error) {
      toast.error(errorMessageFrom(error) ?? t('settings.pages.system.sections.section.developer.sections.section.plugin-host.errors.cancel-import'))
    }
  }

  return { plan, prepare, commit, cancel }
}
