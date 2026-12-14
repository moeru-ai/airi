<script setup lang="ts">
import type { BubblePart, BubblePartPlace } from '../../../../libs/bubble-cards'

import { computed } from 'vue'

import { chatBubbleCards } from '../bubble-cards'

/**
 * One part of a bubble, drawn by the card of its kind. A part without a card, or with data that its card refuses, shows
 * its text.
 */
const props = defineProps<{
  part: BubblePart
  place: BubblePartPlace
}>()

const view = computed(() => chatBubbleCards.cardOf(props.part.kind)?.draw(props.part.data, props.place))
</script>

<template>
  <component :is="view.component" v-if="view" v-bind="view.props" />
  <p v-else-if="part.text" :class="['m-0 flex items-center gap-1.5 text-sm', 'text-neutral-500 dark:text-neutral-400']">
    <span :class="['i-mingcute:information-line shrink-0']" aria-hidden="true" />
    <span :class="['min-w-0 break-words']">{{ part.text }}</span>
  </p>
</template>
