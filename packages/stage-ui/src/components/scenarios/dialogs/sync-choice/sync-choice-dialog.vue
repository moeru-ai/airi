<script setup lang="ts">
import type { SyncCategory } from '../../../../stores/sync-preferences'

import { Button, ResponsiveDialog } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import SyncChoicePanel from './sync-choice-panel.vue'

import { useAccountSyncStore } from '../../../../stores/account-sync'
import { syncCategories, useSyncPreferencesStore } from '../../../../stores/sync-preferences'

/**
 * Asks what syncs after a sign-in that did not choose, for example a sign-in from the account page or from a chat
 * error. Nothing syncs until the user continues. A closed dialog opens again on the next start while the choice waits.
 *
 * Use when:
 * - The app root of a window where the user works, once per window.
 */
const { t } = useI18n()
const syncPreferences = useSyncPreferencesStore()
const { awaitingChoice } = storeToRefs(useAccountSyncStore())

const open = ref(false)
const switches = ref({} as Record<SyncCategory, boolean>)

watch(awaitingChoice, (waiting) => {
  if (!waiting) {
    open.value = false
    return
  }
  switches.value = Object.fromEntries(syncCategories.map(category => [category, syncPreferences.isSwitchOn(category)])) as Record<SyncCategory, boolean>
  open.value = true
}, { immediate: true })

function confirm() {
  syncPreferences.choose(switches.value)
  open.value = false
}
</script>

<template>
  <ResponsiveDialog
    v-model="open"
    :title="t('settings.dialogs.onboarding.sync.dialog.title')"
    :hide-title="false"
    size="md"
  >
    <div :class="['flex flex-col gap-4']">
      <p :class="['text-sm text-neutral-600 dark:text-neutral-400']">
        {{ t('settings.dialogs.onboarding.sync.dialog.description') }}
      </p>
      <SyncChoicePanel
        v-model="switches"
        :title="t('settings.dialogs.onboarding.sync.dialog.switch')"
      />
      <Button
        variant="primary"
        size="lg"
        :label="t('settings.dialogs.onboarding.sync.dialog.confirm')"
        @click="confirm"
      />
    </div>
  </ResponsiveDialog>
</template>
