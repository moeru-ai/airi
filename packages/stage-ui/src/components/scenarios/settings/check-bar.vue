<script setup lang="ts">
import { translateMetadata } from '@proj-airi/i18n'
import { Checkbox } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

import Bar from './bar.vue'

defineProps<{
  text: string
  description?: string
  disabled?: boolean
}>()

const { t } = useI18n()

const model = defineModel<boolean>({ required: true })
</script>

<template>
  <Bar :text="text" :description="description">
    <Checkbox
      v-model="model"
      :disabled="disabled"
      :aria-label="translateMetadata(t, text)"
      :class="['shrink-0', 'ring-1 ring-inset ring-neutral-400/50 dark:ring-neutral-500/50']"
    />
  </Bar>
</template>
