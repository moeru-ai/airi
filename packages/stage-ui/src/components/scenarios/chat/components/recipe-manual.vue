<script setup lang="ts">
import ToolCallScrollArea from './tool-call-scroll-area.vue'

/**
 * The manual of a recipe as the chat shows it: its steps, and under them what the host read from the code of its cards.
 * The card of the recipe tool and the recipes under a message of the owner show a manual the same way.
 */
const props = defineProps<{
  instructions: string
  /** What the host read from the code of the cards (see `recipeManualOf`). */
  reference?: string
}>()
</script>

<template>
  <ToolCallScrollArea>
    <p :class="['m-0 whitespace-pre-wrap break-words']">
      {{ props.instructions }}
    </p>
    <p v-if="props.reference" :class="['m-0 mt-2 whitespace-pre-wrap break-words', 'text-neutral-500 dark:text-neutral-400']">
      {{ props.reference }}
    </p>
  </ToolCallScrollArea>
</template>
