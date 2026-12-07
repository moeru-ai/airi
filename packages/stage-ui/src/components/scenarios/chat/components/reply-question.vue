<script setup lang="ts">
import type { ChatQuestion } from '../../../../types/chat'

import { ListItemButton } from '@proj-airi/ui'

import { answerSurfaceClasses } from './reply-answer-classes'

/**
 * One question of a reply and its answers. The answer that the owner picked shows selected. A locked question keeps its
 * answers in view, faint, except the picked one.
 */
const props = defineProps<{
  question: ChatQuestion
  /** The picked or sent answer, or an empty string. */
  answer: string
  locked: boolean
}>()

const emit = defineEmits<{
  pick: [label: string]
}>()
</script>

<template>
  <div :class="['flex flex-col gap-1.5']">
    <p :class="['m-0 text-sm font-medium', 'text-neutral-800 dark:text-neutral-100']">
      {{ props.question.question }}
    </p>
    <div
      v-for="(option, index) in props.question.options"
      :key="index"
      :class="[answerSurfaceClasses, props.locked && props.answer !== option.label ? 'opacity-50' : '']"
    >
      <ListItemButton
        :title="option.label"
        :description="option.description"
        :selected="props.answer === option.label"
        :disabled="props.locked"
        @click="emit('pick', option.label)"
      />
    </div>
    <!-- An answer of the owner's own shows as one more selected row. -->
    <div v-if="props.answer && !props.question.options.some(option => option.label === props.answer)" :class="answerSurfaceClasses">
      <ListItemButton :title="props.answer" selected disabled />
    </div>
  </div>
</template>
