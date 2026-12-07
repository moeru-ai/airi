<script setup lang="ts">
import { Input } from '@proj-airi/ui'
import { computed, inject, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

import { cardRepliesKey } from '../replies'

/**
 * A sentence with a blank, for something that only the owner knows, for example a date or a budget. The owner reads the
 * message that the send button sends, with the blank where `{}` stands. The program check requires one `{}` in a message.
 * A card without a message sends the words alone. While the card cannot send, the send button is gone.
 */
const props = defineProps<{
  label: string
  message?: string
}>()

const { t } = useI18n()
const replies = inject(cardRepliesKey, undefined)
const disabled = computed(() => !replies || replies.disabled.value)
const value = shallowRef('')

/** The words around the blank, with the spacing of the message. */
const parts = computed(() => {
  const [before = '', after = ''] = (props.message ?? '{}').split('{}')
  return { before, after }
})

async function send() {
  const words = value.value.trim()
  if (disabled.value || !words)
    return
  if (await replies?.send(`${parts.value.before}${words}${parts.value.after}`))
    value.value = ''
}
</script>

<template>
  <!-- The tray gives 6px corners, and the 4px padding gives the send button 2px corners. -->
  <form
    :class="[
      'flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md py-1 pl-2.5 pr-1 text-xs',
      'bg-white text-neutral-700 shadow-sm dark:bg-neutral-800 dark:text-neutral-200 dark:shadow-none',
    ]"
    @submit.prevent="send"
  >
    <span v-if="parts.before.trim()" :class="['min-w-0']">{{ parts.before.trim() }}</span>
    <span :class="['min-w-28 flex-1']">
      <Input v-model="value" variant="primary-dimmed" :disabled="disabled" :aria-label="props.label" :placeholder="props.label" />
    </span>
    <span v-if="parts.after.trim()" :class="['min-w-0']">{{ parts.after.trim() }}</span>
    <button
      v-if="!disabled"
      type="submit"
      :disabled="!value.trim()"
      :class="[
        'ml-auto shrink-0 inline-flex items-center gap-1 rounded-sm px-2.5 py-1 text-xs font-medium outline-none',
        'bg-primary-500 text-white transition-colors duration-150 hover:bg-primary-600',
        'disabled:pointer-events-none disabled:bg-neutral-200 disabled:text-neutral-400 dark:disabled:bg-neutral-700 dark:disabled:text-neutral-500',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
    >
      <span aria-hidden="true" :class="['i-tabler:send', 'text-xs']" />
      {{ t('stage.chat.card.send') }}
    </button>
  </form>
</template>
