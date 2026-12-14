<script setup lang="ts">
import { computed, inject } from 'vue'

import { cardEventsKey } from '../replies'

/** A button that sends `event`, with `value` when it has one, to the card script. */
const props = defineProps<{
  label: string
  event: string
  value?: string
}>()

const events = inject(cardEventsKey, undefined)
const disabled = computed(() => !events || events.disabled.value)

function press() {
  if (!disabled.value)
    events?.emit(props.event, props.value)
}
</script>

<template>
  <button
    type="button"
    :disabled="disabled"
    :class="[
      'max-w-full self-start rounded-md px-2.5 py-1 text-xs outline-none',
      'bg-white text-neutral-800 shadow-sm transition-colors duration-150',
      'hover:bg-primary-500 hover:text-white',
      'dark:bg-neutral-800 dark:text-neutral-100 dark:shadow-none dark:hover:bg-primary-500 dark:hover:text-white',
      'disabled:cursor-default disabled:opacity-50 disabled:hover:bg-white disabled:hover:text-neutral-800',
      'dark:disabled:hover:bg-neutral-800 dark:disabled:hover:text-neutral-100',
      'focus-visible:ring-2 focus-visible:ring-primary-400/60',
    ]"
    @click="press"
  >
    {{ props.label }}
  </button>
</template>
