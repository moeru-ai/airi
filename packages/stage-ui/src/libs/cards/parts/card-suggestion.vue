<script setup lang="ts">
import { computed, inject } from 'vue'

import { cardRepliesKey } from '../replies'

/**
 * A next message that the owner can send with one tap. It sends `message`, or the label when the card has none. The
 * arrow says that a tap sends it.
 */
const props = defineProps<{
  label: string
  message?: string
}>()

const replies = inject(cardRepliesKey, undefined)
const disabled = computed(() => !replies || replies.disabled.value)

function send() {
  if (!disabled.value)
    replies?.send(props.message?.trim() || props.label)
}
</script>

<template>
  <button
    type="button"
    :disabled="disabled"
    :class="[
      'group max-w-full inline-flex items-center gap-1 rounded-md py-1 pl-2 pr-2.5 text-left text-xs outline-none',
      'bg-white text-neutral-800 shadow-sm transition-colors duration-150',
      'hover:bg-primary-500 hover:text-white',
      'dark:bg-neutral-800 dark:text-neutral-100 dark:shadow-none dark:hover:bg-primary-500 dark:hover:text-white',
      'disabled:cursor-default disabled:opacity-50 disabled:hover:bg-white disabled:hover:text-neutral-800',
      'dark:disabled:hover:bg-neutral-800 dark:disabled:hover:text-neutral-100',
      'focus-visible:ring-2 focus-visible:ring-primary-400/60',
    ]"
    @click="send"
  >
    <span
      aria-hidden="true"
      :class="['i-tabler:arrow-up-right', 'shrink-0 text-[13px] text-primary-500 transition-colors duration-150 group-hover:text-white group-disabled:text-primary-500']"
    />
    <span :class="['min-w-0']">{{ props.label }}</span>
  </button>
</template>
