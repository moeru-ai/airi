<script setup lang="ts">
import type { DisplayModel } from '../../../../stores/display-models'

import { ResponsiveDialog } from '@proj-airi/ui'

import ModelManager from './model-selector.vue'

const props = defineProps<{
  selectedModel?: DisplayModel
}>()
const emits = defineEmits<{
  (e: 'pick', value: DisplayModel | undefined): void
}>()
const showDialog = defineModel('show', { type: Boolean, default: false, required: false })
</script>

<template>
  <ResponsiveDialog
    v-model="showDialog"
    title="Models"
    size="5xl"
    lazy-portal
    content-class="md:overflow-y-auto scrollbar-none"
  >
    <template v-if="$slots.default" #trigger>
      <slot />
    </template>
    <ModelManager :selected-model="props.selectedModel" @close="showDialog = false" @pick="value => emits('pick', value)" />
  </ResponsiveDialog>
</template>
