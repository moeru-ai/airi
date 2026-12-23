<script setup lang="ts">
import type { ChatQuestion } from '../../../../types/chat'

import { IconButton, Input } from '@proj-airi/ui'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

import ReplyAnswerRow from './reply-answer-row.vue'

/**
 * One question of a reply: its answers to pick, and a line for an answer of the owner's own while the question takes
 * answers. The answer that the owner picked shows selected. A locked question keeps its answers in view, faint, except
 * the picked one.
 */
const props = defineProps<{
  question: ChatQuestion
  /** The picked or sent answer, or an empty string. */
  answer: string
  locked: boolean
  /** A question among several moves on after an answer. A single question sends it. */
  several: boolean
  /** Takes an answer. Resolves whether it was taken, so the line of an own answer keeps its words after a failed send. */
  take: (answer: string) => Promise<boolean>
}>()

const { t } = useI18n()
const ownAnswer = ref('')

async function takeOwnAnswer() {
  if (await props.take(ownAnswer.value))
    ownAnswer.value = ''
}
</script>

<template>
  <div :class="['flex flex-col gap-1.5']">
    <p :class="['m-0 text-sm font-medium', 'text-neutral-800 dark:text-neutral-100']">
      {{ props.question.question }}
    </p>
    <ReplyAnswerRow
      v-for="(option, index) in props.question.options"
      :key="index"
      :title="option.label"
      :description="option.description"
      :selected="props.answer === option.label"
      :readonly="props.locked"
      :faint="props.locked && props.answer !== option.label"
      @select="props.take(option.label)"
    />
    <!-- An answer of the owner's own shows as one more selected row. -->
    <ReplyAnswerRow v-if="props.answer && !props.question.options.some(option => option.label === props.answer)" :title="props.answer" selected readonly />
    <form v-if="!props.locked" :class="['flex items-center gap-1.5']" @submit.prevent="takeOwnAnswer">
      <Input v-model="ownAnswer" variant="primary-dimmed" :aria-label="t('stage.chat.reply-choices.other')" :placeholder="t('stage.chat.reply-choices.other')" />
      <IconButton
        type="submit"
        :icon="props.several ? 'i-mingcute:arrow-right-line' : 'i-mingcute:send-plane-line'"
        :disabled="!ownAnswer.trim()"
        :aria-label="props.several ? t('stage.chat.reply-choices.next') : t('stage.chat.reply-choices.send')"
        :title="props.several ? t('stage.chat.reply-choices.next') : t('stage.chat.reply-choices.send')"
        :class="['size-8 rounded-lg', 'text-primary-600 hover:bg-primary-100 dark:text-primary-300 dark:hover:bg-primary-900/60']"
      />
    </form>
  </div>
</template>
