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
    class="w-full flex cursor-pointer items-center justify-between rounded-lg px-4 py-3 text-sm outline-none transition-all duration-250 ease-in-out"
    bg="neutral-50 dark:neutral-800"
    hover="bg-neutral-100 dark:bg-neutral-700"
  >
    <div>
      {{ translateMetadata(t, text) }}
      <div v-if="description" text="sm neutral-500">
        {{ translateMetadata(t, description) }}
      </div>
    </div>
    <slot />
  </label>
</template>
