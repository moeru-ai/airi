<script setup lang="ts">
import type { DataSettingsStatusEmits } from '@proj-airi/stage-pages/pages/settings/data/status'

import { useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { createDataSettingsStatusHelpers } from '@proj-airi/stage-pages/pages/settings/data/status'
import { useAnalytics } from '@proj-airi/stage-ui/composables'
import { useDataMaintenance } from '@proj-airi/stage-ui/composables/use-data-maintenance'
import { Button, DoubleCheckButton } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

import { electronCenterMainWindow } from '../../../../../shared/eventa'

const emit = defineEmits<DataSettingsStatusEmits>()
const { t } = useI18n()
const { trackDataAction } = useAnalytics()
const { resetDesktopApplicationState } = useDataMaintenance()
const { emitStatus, handleActionError } = createDataSettingsStatusHelpers(emit, t('settings.pages.data.status.action_error'))
const centerMainWindow = useElectronEventaInvoke(electronCenterMainWindow)

/**
 * Clears persisted desktop state from the local application data folder.
 */
async function resetDesktopState() {
  try {
    await resetDesktopApplicationState()
    trackDataAction({ action: 'desktop_state_reset' })
    emitStatus(t('settings.pages.data.status.desktop_reset'))
  }
  catch (error) {
    handleActionError(error)
  }
}

/**
 * Moves the main AIRI desktop window back to the current display center.
 */
async function handleCenterMainWindow() {
  try {
    await centerMainWindow()
    emitStatus(t('settings.pages.data.status.desktop_window_centered'))
  }
  catch (error) {
    handleActionError(error)
  }
}
</script>

<template>
  <div :class="['border-2 border-amber-300/10 rounded-xl bg-amber-50/80 p-4 shadow-sm', 'dark:border-amber-500/10 dark:bg-amber-500/10']">
    <div :class="['flex flex-wrap items-start justify-between gap-x-4 gap-y-3']">
      <div :class="['min-w-0 flex flex-1 basis-48 flex-col gap-1']">
        <div :class="['text-lg text-amber-700 font-medium dark:text-amber-200']">
          {{ t('settings.pages.data.sections.desktop.title') }}
        </div>
        <p :class="['text-sm text-amber-700/80 dark:text-amber-200/80']">
          {{ t('settings.pages.data.sections.desktop.description') }}
        </p>
      </div>
      <div :class="['ml-auto flex flex-col items-end gap-2']">
        <Button icon="i-solar:target-linear" @click="handleCenterMainWindow">
          {{ t('settings.pages.data.sections.desktop.center') }}
        </Button>
        <DoubleCheckButton color="orange" @confirm="resetDesktopState">
          {{ t('settings.pages.data.sections.desktop.reset') }}
          <template #confirm>
            {{ t('settings.pages.data.confirmations.yes') }}
          </template>
          <template #cancel>
            {{ t('settings.pages.card.cancel') }}
          </template>
        </DoubleCheckButton>
      </div>
    </div>
  </div>
</template>
