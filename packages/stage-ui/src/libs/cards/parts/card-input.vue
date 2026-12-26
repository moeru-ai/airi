<script setup lang="ts">
import { computed, inject } from 'vue'
import { useI18n } from 'vue-i18n'

import { cardRepliesKey } from '../replies'
import { useCardView } from '../view-state'

/**
 * A sentence with a blank, for something that only the owner knows, for example a date or a budget. The sentence is the
 * message that the send button sends, with the words of the owner where `{}` stands. The program check requires one `{}`
 * in a message. A card without a message sends the words alone.
 *
 * The blank is a dashed line in the sentence, and the pencil says that it takes words. While the card cannot send, the
 * pencil and the send button are gone.
 */
const props = defineProps<{
  /** Its place in the card, which names its view (see `useCardView`). */
  place: string
  label: string
  message?: string
}>()

const { t } = useI18n()
const replies = inject(cardRepliesKey, undefined)
const disabled = computed(() => !replies || replies.disabled.value)
const value = useCardView(props.place, '')

/**
 * The words around the blank, with the spacing of the message. The blank keeps the character after it, and the send
 * button keeps the last character, so a narrow card never starts a line with a mark or with the button.
 */
const parts = computed(() => {
  const [before = '', after = ''] = (props.message ?? '{}').split('{}')
  const tail = after.length > 1 ? after.slice(-1) : ''
  return { before, lead: after.slice(0, 1), middle: after.slice(1, after.length - tail.length), tail }
})

const sendButton = computed(() => ({
  'type': 'submit' as const,
  'disabled': !value.value.trim(),
  'aria-label': t('stage.chat.card.send'),
  'title': t('stage.chat.card.send'),
  'class': [
    'ml-1.5 size-5 inline-grid place-items-center rounded-full align-middle outline-none',
    'bg-primary-500 text-white transition-colors duration-150 hover:bg-primary-600',
    'disabled:pointer-events-none disabled:bg-neutral-200 disabled:text-neutral-400 dark:disabled:bg-neutral-700 dark:disabled:text-neutral-500',
    'focus-visible:ring-2 focus-visible:ring-primary-400/60',
  ],
}))

async function send() {
  const words = value.value.trim()
  if (disabled.value || !words)
    return
  if (await replies?.send(`${parts.value.before}${words}${parts.value.lead}${parts.value.middle}${parts.value.tail}`))
    value.value = ''
}
</script>

<template>
  <!-- Each piece of text is an element of its own, so the template adds no spaces between Chinese characters. -->
  <form
    :class="[
      'rounded-md py-1.5 pl-2.5 pr-1.5 text-xs leading-[22px]',
      'bg-white text-neutral-700 shadow-sm dark:bg-neutral-800 dark:text-neutral-200 dark:shadow-none',
    ]"
    @submit.prevent="send"
  >
    <span>{{ parts.before }}</span>
    <span :class="['whitespace-nowrap']">
      <label
        :class="[
          'mx-0.5 max-w-full inline-flex items-center gap-0.5 px-px align-bottom',
          'border-b-[1.5px] border-dashed transition-colors duration-150',
          disabled
            ? 'cursor-default border-neutral-300 text-neutral-500 dark:border-neutral-600 dark:text-neutral-400'
            : 'cursor-text border-primary-300 text-neutral-900 focus-within:border-primary-500 dark:border-primary-700 dark:text-white dark:focus-within:border-primary-400',
        ]"
      >
        <input
          v-model="value"
          :disabled="disabled"
          :aria-label="props.label"
          :placeholder="props.label"
          enterkeyhint="send"
          :class="[
            'max-w-full min-w-[4em] flex-[0_1_auto] [field-sizing:content]',
            'border-0 bg-transparent p-0 text-xs font-medium leading-[18px] text-inherit outline-none',
            'placeholder:font-normal placeholder:text-neutral-400 dark:placeholder:text-neutral-500',
          ]"
        >
        <span v-if="!disabled" aria-hidden="true" :class="['i-tabler:pencil', 'shrink-0 text-xs text-primary-500 dark:text-primary-400']" />
      </label>
      <span>{{ parts.lead }}</span>
      <button v-if="!parts.tail && !disabled" v-bind="sendButton">
        <span aria-hidden="true" :class="['i-tabler:arrow-up', 'size-3']" />
      </button>
    </span>
    <span>{{ parts.middle }}</span>
    <span v-if="parts.tail" :class="['whitespace-nowrap']">
      <span>{{ parts.tail }}</span>
      <button v-if="!disabled" v-bind="sendButton">
        <span aria-hidden="true" :class="['i-tabler:arrow-up', 'size-3']" />
      </button>
    </span>
  </form>
</template>
