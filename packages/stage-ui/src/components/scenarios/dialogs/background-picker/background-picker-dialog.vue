<script setup lang="ts">
import type { BackgroundOption } from './types'

import { ResponsiveDialog } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

import BackgroundPicker from './background-picker.vue'

const props = defineProps<{
  options: BackgroundOption[]
}>()
const emit = defineEmits<{
  (e: 'apply', payload: { option: BackgroundOption, color?: string }): void
  (e: 'remove', option: BackgroundOption): void
}>()
const showDialog = defineModel({ type: Boolean, default: false, required: false })
const selected = defineModel<BackgroundOption | undefined>('selected', { default: undefined })

const { t } = useI18n()
</script>

<template>
  <ResponsiveDialog
    v-model="showDialog"
    :title="t('stage.background-picker.title')"
    size="5xl"
    content-class="max-h-[85vh]"
  >
    <BackgroundPicker
      v-model="selected"
      :options="props.options"
      allow-upload
      :class="['min-h-0 flex-1']"
      @apply="payload => { emit('apply', payload); showDialog = false }"
      @import="payload => emit('apply', payload)"
      @remove="option => emit('remove', option)"
    />
  </ResponsiveDialog>
</template>
