<script setup lang="ts">
import { ResponsiveDialog } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

import HearingConfig from './hearing-config.vue'

const props = defineProps<{
  overlayDim?: boolean
  overlayBlur?: boolean
  /** Runs only when the user turns the microphone on in this dialog. */
  beforeEnable?: () => Promise<void>
}>()

/** Opening the dialog does not request microphone permission. Only the microphone switch inside it does. */
const showDialog = defineModel('show', { type: Boolean, default: false, required: false })

const { t } = useI18n()
</script>

<template>
  <ResponsiveDialog
    v-model="showDialog"
    :title="t('settings.pages.modules.hearing.title')"
    size="lg"
    :overlay-dim="props.overlayDim ?? false"
    :overlay-blur="props.overlayBlur ?? false"
    content-test-id="hearing-config-dialog"
    content-class="md:overflow-y-auto"
  >
    <template v-if="$slots.default" #trigger>
      <slot />
    </template>
    <HearingConfig :before-enable="props.beforeEnable" />
    <slot name="extra" />
  </ResponsiveDialog>
</template>
