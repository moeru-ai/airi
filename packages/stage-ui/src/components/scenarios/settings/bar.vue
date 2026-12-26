<script setup lang="ts">
import { translateMetadata } from '@proj-airi/i18n'
import { useI18n } from 'vue-i18n'

defineProps<{
  text: string
  description?: string
}>()

const { t } = useI18n()
</script>

<template>
  <label
    :class="[
      'w-full',
      'flex items-center justify-between',
      'cursor-pointer',
      'rounded-lg outline-none',
      'bg-neutral-50',
      'px-4 py-3',
      'text-sm',
      'transition-all duration-250 ease-in-out',
      'dark:bg-neutral-800 dark:hover-bg-neutral-700',
      'hover-bg-neutral-100',
    ]"
  >
    <div>
      {{ translateMetadata(t, text) }}
      <div v-if="description" class="text-sm text-neutral-500">
        {{ translateMetadata(t, description) }}
      </div>
    </div>
    <slot />
  </label>
</template>
