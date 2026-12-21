<script setup lang="ts">
import type { ChatSessionsExport } from '@proj-airi/stage-ui/types/chat-session'

import type { DataSettingsStatusEmits } from '../status'

import { useAnalytics } from '@proj-airi/stage-ui/composables'
import { useDataMaintenance } from '@proj-airi/stage-ui/composables/use-data-maintenance'
import { exportData, importData } from '@proj-airi/stage-ui/libs/data-transfer'
import { CHAT_MIGRATION_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { createChatSessionsExportAdapter, createChatSessionsImportAdapter } from '@proj-airi/stage-ui/services/data-transfer/chat-sessions'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { Button, DoubleCheckButton } from '@proj-airi/ui'
import { computed, shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

import { createDataSettingsStatusHelpers } from '../status'

interface Props {
  /** Mirrors a validated desktop import into the chat authority renderer. */
  syncImportedChats?: (payload: ChatSessionsExport) => Promise<void>
}

const props = defineProps<Props>()
const emit = defineEmits<DataSettingsStatusEmits>()
const { t } = useI18n()
const router = useRouter()
const featureFlags = useFeatureFlagsStore()
const migrationEnabled = computed(() => featureFlags.isEnabled(CHAT_MIGRATION_FLAG.key))
const { trackDataAction } = useAnalytics()
const importFileInput = useTemplateRef<HTMLInputElement>('importFileInput')
const importError = shallowRef('')
const {
  deleteAllChatSessions,
} = useDataMaintenance()
const { emitStatus, handleActionError } = createDataSettingsStatusHelpers(emit, t('settings.pages.data.status.action_error'))

function triggerImportPicker() {
  importFileInput.value?.click()
}

async function triggerExport() {
  try {
    const { blob } = await exportData(createChatSessionsExportAdapter())
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `airi-chat-sessions-${new Date().toISOString()}.json`
    anchor.click()
    URL.revokeObjectURL(url)
    trackDataAction({ action: 'chats_exported' })
    emitStatus(t('settings.pages.data.status.exported'))
  }
  catch (error) {
    handleActionError(error)
  }
}

async function deleteChats() {
  try {
    await deleteAllChatSessions()
    trackDataAction({ action: 'chats_cleared' })
    emitStatus(t('settings.pages.data.status.chats_deleted'))
  }
  catch (error) {
    handleActionError(error)
  }
}

async function handleImport(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  if (!file)
    return

  try {
    await importData(createChatSessionsImportAdapter(async payload => await props.syncImportedChats?.(payload)), file)
    importError.value = ''
    trackDataAction({ action: 'chats_imported' })
    emitStatus(t('settings.pages.data.status.imported'))
  }
  catch (error) {
    importError.value = t('settings.pages.data.status.import_error')
    handleActionError(error, importError.value)
  }
  finally {
    target.value = ''
  }
}
</script>

<template>
  <div :class="['rounded-xl bg-neutral-50 p-4 dark:bg-neutral-900']">
    <div :class="['grid grid-cols-1 items-start gap-3 md:grid-cols-[minmax(0,1fr)_auto]']">
      <div :class="['flex flex-col gap-1 md:max-w-[560px]']">
        <div :class="['text-lg font-medium']">
          {{ t('settings.pages.data.sections.chats.title') }}
        </div>
        <p :class="['text-sm text-neutral-600 dark:text-neutral-400']">
          {{ t('settings.pages.data.sections.chats.description') }}
        </p>
      </div>
      <div :class="['flex flex-col items-start gap-2 sm:items-end']">
        <div :class="['flex flex-wrap gap-2']">
          <Button :aria-label="t('settings.pages.data.sections.chats.export')" @click="triggerExport">
            {{ t('settings.pages.data.actions.export') }}
          </Button>
          <Button :aria-label="t('settings.pages.data.sections.chats.import')" @click="triggerImportPicker">
            {{ t('settings.pages.data.actions.import') }}
          </Button>
          <Button v-if="migrationEnabled" @click="router.push('/settings/data/migrate')">
            {{ t('settings.pages.data.sections.chats.migrate') }}
          </Button>
        </div>
        <DoubleCheckButton @confirm="deleteChats">
          {{ t('settings.pages.data.sections.chats.delete') }}
          <template #confirm>
            {{ t('settings.pages.data.confirmations.yes') }}
          </template>
          <template #cancel>
            {{ t('settings.pages.card.cancel') }}
          </template>
        </DoubleCheckButton>
      </div>
    </div>
    <input ref="importFileInput" type="file" accept="application/json" :class="['hidden']" @change="handleImport">
    <p v-if="importError" :class="['text-sm text-red-500']">
      {{ importError }}
    </p>
  </div>
</template>
