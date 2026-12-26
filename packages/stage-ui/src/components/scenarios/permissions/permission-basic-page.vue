<script setup lang="ts">
import type { DevicePermission } from '../../../stores/device-permissions'

import { useI18n } from 'vue-i18n'

import PermissionPageLayout from './permission-page-layout.vue'
import PermissionStatusLine from './permission-status-line.vue'

import { permissionIcons } from './permission-icons'
import { usePermissionLabels } from './use-permission-labels'

defineProps<{
  permission: DevicePermission
  granted: boolean
}>()

const { t } = useI18n()

const { permissionOn } = usePermissionLabels()

const permissionBody = {
  'microphone': () => t('settings.dialogs.onboarding.permissions.flow.microphone.body'),
  'accessibility': () => t('settings.dialogs.onboarding.permissions.flow.accessibility.body'),
  'push-to-talk': () => t('settings.dialogs.onboarding.permissions.flow.push-to-talk.body'),
  'screen-recording': () => t('settings.dialogs.onboarding.permissions.flow.screen-recording.body'),
  'notifications': () => t('settings.dialogs.onboarding.permissions.flow.notifications.body'),
}

const permissionTitle = {
  'microphone': () => t('settings.dialogs.onboarding.permissions.flow.microphone.title'),
  'accessibility': () => t('settings.dialogs.onboarding.permissions.flow.accessibility.title'),
  'push-to-talk': () => t('settings.dialogs.onboarding.permissions.flow.push-to-talk.title'),
  'screen-recording': () => t('settings.dialogs.onboarding.permissions.flow.screen-recording.title'),
  'notifications': () => t('settings.dialogs.onboarding.permissions.flow.notifications.title'),
}
</script>

<template>
  <PermissionPageLayout
    :title="permissionTitle[permission.kind]()"
    :description="permissionBody[permission.kind]()"
  >
    <PermissionStatusLine v-if="granted" tone="ok">
      {{ permissionOn[permission.kind]() }}
    </PermissionStatusLine>

    <template #stage>
      <div
        :class="[
          'size-33 flex items-center justify-center rounded-full transition-colors duration-300',
          granted
            ? 'bg-green-100 text-green-600 dark:bg-green-900/40 dark:text-green-300'
            : 'bg-neutral-200 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400',
        ]"
      >
        <span :class="[granted ? 'i-mingcute:check-line animate-bounce-in animate-duration-300' : permissionIcons[permission.kind], 'size-12']" aria-hidden="true" />
      </div>
    </template>
  </PermissionPageLayout>
</template>
