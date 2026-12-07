<script setup lang="ts">
import type { ChatSlicesChoices } from '../../../../types/chat'

import { Button, IconButton, Input, ListItemButton } from '@proj-airi/ui'
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import ReplyQuestion from './reply-question.vue'

import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useReplyActions } from '../composables/use-reply-actions'
import { answerSurfaceClasses } from './reply-answer-classes'

/**
 * The questions that a reply asks the owner, under the reply. Each question has answers to pick, and one line takes an
 * answer of the owner's own.
 *
 * - One question: a pick sends its answer at once.
 * - Several questions: the headers are tabs, and one question shows at a time. A pick moves on to the next question,
 *   and the summary sends every answer in one message, one line for each header.
 *
 * The reply keeps the answers as soon as the chat stores the message of the owner, so the questions show them at once,
 * also while the reply to them streams. The questions lock once the owner has written after the reply, also without
 * answering them.
 */
const props = defineProps<{
  choices: ChatSlicesChoices
  /** The reply that asks. A reply that streams now has no answers yet. */
  messageId?: string
  /** Which questions of the reply these are, when a reply asks more than once. */
  choicesIndex: number
}>()

const { t } = useI18n()
const KEY = 'stage.chat.reply-choices'
const sessions = useChatSessionStore()
const { locked, send } = useReplyActions(() => props.messageId)

const questions = computed(() => props.choices.questions)
const several = computed(() => questions.value.length > 1)
const sentAnswers = computed(() => props.choices.answers)

/** The answers that the owner picked or wrote so far, one for each question. */
const picks = ref<string[]>(questions.value.map(() => ''))
const ownAnswer = ref('')
const step = ref<number | 'summary'>(0)
/** True from a send until the chat stored the message. The send controls hide then, and come back when it failed. */
const sending = ref(false)

/** The question that takes an answer of the owner's own now, or -1 when none does. */
const ownAnswerIndex = computed(() => {
  if (locked.value || sentAnswers.value || sending.value)
    return -1
  if (!several.value)
    return 0
  return typeof step.value === 'number' ? step.value : -1
})
const allPicked = computed(() => picks.value.every(item => item.trim()))

function answerOf(index: number) {
  return sentAnswers.value?.[index] ?? picks.value[index] ?? ''
}

async function sendAnswers(answers: string[]) {
  // The message renders as Markdown, which joins plain lines, so each answer is a list item.
  const text = several.value
    ? questions.value.map((question, index) => `- ${t(`${KEY}.answer-line`, { header: question.header, answer: answers[index] })}`).join('\n')
    : answers[0]!
  sending.value = true
  try {
    const sessionId = await send(text)
    // A synced action clones its arguments to the window that runs it, and a reactive array does not clone.
    if (sessionId && props.messageId)
      await sessions.storeQuestionAnswers(sessionId, props.messageId, props.choicesIndex, [...answers])
  }
  finally {
    sending.value = false
  }
}

function pick(index: number, answer: string) {
  const value = answer.trim()
  if (locked.value || sentAnswers.value || sending.value || !value)
    return
  if (!several.value) {
    void sendAnswers([value])
    return
  }
  picks.value[index] = value
  // The next question without an answer shows. With every question answered, the summary shows.
  const next = picks.value.findIndex((item, other) => other > index && !item)
  const first = picks.value.findIndex(item => !item)
  if (next >= 0)
    step.value = next
  else if (first >= 0)
    step.value = first
  else
    step.value = 'summary'
}

function pickOwnAnswer() {
  if (ownAnswerIndex.value < 0)
    return
  pick(ownAnswerIndex.value, ownAnswer.value)
  ownAnswer.value = ''
}
</script>

<template>
  <div role="group" :aria-label="t(`${KEY}.label`)" :class="['flex flex-col gap-2']">
    <!-- The answers that went back, one line for each header. -->
    <div v-if="several && sentAnswers" :class="['flex flex-col gap-1']">
      <div v-for="(question, index) in questions" :key="index" :class="answerSurfaceClasses">
        <ListItemButton :title="sentAnswers[index] || '—'" :description="question.header" selected disabled>
          <template #trailing>
            <span aria-hidden="true" :class="['i-mingcute:check-line', 'text-sm text-primary-500 dark:text-primary-400']" />
          </template>
        </ListItemButton>
      </div>
    </div>

    <TabsRoot v-else-if="several" v-model="step" :class="['flex flex-col gap-2']">
      <TabsList :class="['flex flex-wrap gap-1']">
        <TabsTrigger
          v-for="(question, index) in questions"
          :key="index"
          :value="index"
          :disabled="locked"
          :class="[
            'flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs outline-none',
            'transition-colors duration-150 motion-reduce:transition-none',
            'focus-visible:ring-2 focus-visible:ring-primary-400/60',
            'data-[state=active]:bg-primary-500 data-[state=active]:text-white',
            picks[index]
              ? 'bg-primary-100 text-primary-700 dark:bg-primary-900/60 dark:text-primary-200'
              : 'bg-white/60 text-neutral-600 hover:bg-white dark:bg-neutral-900/40 dark:text-neutral-300',
          ]"
        >
          <span v-if="picks[index] && step !== index" aria-hidden="true" :class="['i-mingcute:check-line', 'text-[11px]']" />
          {{ question.header }}
        </TabsTrigger>
      </TabsList>
      <TabsContent v-for="(question, index) in questions" :key="index" :value="index" :class="['outline-none']">
        <ReplyQuestion :question="question" :answer="answerOf(index)" :locked="locked" @pick="label => pick(index, label)" />
      </TabsContent>
      <!-- Every question has an answer: the answers, each a way back to its question while they can change. -->
      <TabsContent value="summary" :class="['flex flex-col gap-1 outline-none']">
        <div v-for="(question, index) in questions" :key="index" :class="answerSurfaceClasses">
          <ListItemButton :title="picks[index] ?? ''" :description="question.header" :disabled="locked || sending" @click="step = index">
            <template v-if="!locked && !sending" #trailing>
              <span aria-hidden="true" :class="['i-mingcute:edit-2-line', 'text-sm text-neutral-400']" />
            </template>
          </ListItemButton>
        </div>
        <!-- Once the answers went, or while they go, there is nothing to send, so the button is gone, not gray. -->
        <Button
          v-if="!locked && !sending"
          color="primary"
          variant="primary"
          size="sm"
          icon="i-mingcute:send-plane-line"
          :disabled="!allPicked"
          :class="['mt-1 self-end']"
          @click="sendAnswers(picks)"
        >
          {{ t(`${KEY}.send-answers`) }}
        </Button>
      </TabsContent>
    </TabsRoot>

    <ReplyQuestion v-else-if="questions[0]" :question="questions[0]" :answer="answerOf(0)" :locked="locked || Boolean(sentAnswers) || sending" @pick="label => pick(0, label)" />

    <!-- An answer of the owner's own, for the question that shows. -->
    <form v-if="ownAnswerIndex >= 0" :class="['flex items-center gap-1.5']" @submit.prevent="pickOwnAnswer">
      <Input v-model="ownAnswer" variant="primary-dimmed" :aria-label="t(`${KEY}.other`)" :placeholder="t(`${KEY}.other`)" />
      <IconButton
        type="submit"
        :icon="several ? 'i-mingcute:arrow-right-line' : 'i-mingcute:send-plane-line'"
        :disabled="!ownAnswer.trim()"
        :aria-label="several ? t(`${KEY}.next`) : t(`${KEY}.send`)"
        :title="several ? t(`${KEY}.next`) : t(`${KEY}.send`)"
        :class="['size-8 rounded-lg', 'text-primary-600 hover:bg-primary-100 dark:text-primary-300 dark:hover:bg-primary-900/60']"
      />
    </form>
  </div>
</template>
