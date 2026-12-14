<script setup lang="ts">
import type { ChatSlicesChoices } from '../../../../types/chat'

import { Button } from '@proj-airi/ui'
import { useTimeoutFn } from '@vueuse/core'
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import ReplyAnswerRow from './reply-answer-row.vue'
import ReplyQuestion from './reply-question.vue'

import { useAnalytics } from '../../../../composables/use-analytics'
import { useScrollStrip } from '../../../../composables/use-scroll-strip'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useReplyActions } from '../composables/use-reply-actions'

/**
 * The questions that a reply asks the owner, under the reply. Each question has answers to pick, and one line takes an
 * answer of the owner's own.
 *
 * - One question: a pick sends its answer at once.
 * - Several questions: one page for each question, in their order, and a review page after them that sends every
 *   answer in one message, one line for each header. The pages scroll as one row, so a pick, a header, and a swipe all
 *   move it, and a jump over several questions passes the pages between. The headers stand in their order with their
 *   numbers, the review last, and a bar under them fills with the scroll.
 *
 * A picked answer stays in view, selected, for the 150ms of its color change. Then the next question without an
 * answer after it comes, or the review after the last one. The reply keeps the answers as soon as the chat stores the
 * message of the owner, and the review shows them with checks. The questions lock once the owner has written after the
 * reply, also without answering them.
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
const { trackReplyCardInteracted } = useAnalytics()
const { locked, send } = useReplyActions(() => props.messageId)

const questions = computed(() => props.choices.questions)
const several = computed(() => questions.value.length > 1)
const sentAnswers = computed(() => props.choices.answers)
/** The page after the questions. Only several questions have it. */
const reviewPage = computed(() => questions.value.length)

/** The answers that the owner picked or wrote so far, one for each question. */
const picks = ref<string[]>(questions.value.map(() => ''))
// The reply locks while the answers go, so the send controls hide then, and come back when the send failed.
const open = computed(() => !locked.value && !sentAnswers.value)
// The owner can skip a question, so one answer is enough to send.
const anyPicked = computed(() => picks.value.some(item => item.trim()))

const track = useTemplateRef<HTMLElement>('track')
// Questions with sent answers open on their review.
const { position, index: page, height, show } = useScrollStrip(track, () => reviewPage.value + 1, () => sentAnswers.value ? reviewPage.value : 0)
/** The share of the pages that the owner has reached, from the scroll: a question or the review is one share. */
const progress = computed(() => Math.min(Math.max((position.value + 1) / (reviewPage.value + 1), 0), 1))
// The selected header is the page that the row shows. Picking a header only scrolls the row.
const tab = computed({
  get: () => page.value,
  set: (value: number) => show(value),
})

function answerOf(index: number) {
  return sentAnswers.value?.[index] ?? picks.value[index] ?? ''
}

/** The steps in the headers: each question, done once it has an answer, and the review, done once the answers went. */
const steps = computed(() => [
  ...questions.value.map((question, index) => ({ label: question.header, done: Boolean(answerOf(index)) })),
  { label: t(`${KEY}.review`), done: Boolean(sentAnswers.value) },
])

/** Sends the answers in one message. Resolves whether the chat took it. */
async function sendAnswers(answers: string[]) {
  // The message renders as Markdown, which joins plain lines, so each answer is a list item. A skipped question has no
  // line, and the model guesses what it needs from it.
  const text = several.value
    ? questions.value
        .flatMap((question, index) => answers[index] ? [`- ${t(`${KEY}.answer-line`, { header: question.header, answer: answers[index] })}`] : [])
        .join('\n')
    : answers[0]!
  const sessionId = await send(text)
  // A synced action clones its arguments to the window that runs it, and a reactive array does not clone.
  if (sessionId) {
    if (props.messageId)
      await sessions.storeQuestionAnswers(sessionId, props.messageId, props.choicesIndex, [...answers])
    trackReplyCardInteracted({
      card_type: 'reply_choices',
      question_count: questions.value.length,
      answered_count: answers.filter(answer => answer.trim().length > 0).length,
    })
  }
  return Boolean(sessionId)
}

/** The question of the last pick. The next page comes after it. */
const pickedIndex = ref(-1)
// 150ms is the color change of the selected row (`ListItemButton`), so the owner sees the pick land before it leaves.
const { start: moveOnSoon } = useTimeoutFn(() => {
  // A header that the owner opened meanwhile wins over the page after the pick.
  if (page.value !== pickedIndex.value)
    return
  // The pages only go forward: the next question without an answer after this one, or else the review. The review
  // shows the questions that still have no answer.
  const next = picks.value.findIndex((item, other) => other > pickedIndex.value && !item)
  show(next >= 0 ? next : reviewPage.value)
}, 150, { immediate: false })

/**
 * Takes an answer. With one question, it sends the answer. Resolves whether the answer was taken: picked, or sent and
 * stored by the chat.
 */
async function take(index: number, answer: string) {
  const value = answer.trim()
  if (!open.value || !value)
    return false
  if (!several.value)
    return sendAnswers([value])
  picks.value[index] = value
  pickedIndex.value = index
  moveOnSoon()
  return true
}
</script>

<template>
  <div role="group" :aria-label="t(`${KEY}.label`)" :class="['flex flex-col gap-2']">
    <TabsRoot v-if="several" v-model="tab" :class="['flex flex-col gap-2']">
      <!-- The headers in their order. A header takes the owner to its page. -->
      <TabsList :class="['flex flex-wrap items-center gap-x-1 gap-y-1']">
        <template v-for="(step, index) in steps" :key="index">
          <span v-if="index > 0" aria-hidden="true" :class="['i-mingcute:right-line', 'text-xs text-neutral-300 dark:text-neutral-600']" />
          <TabsTrigger
            :value="index"
            :class="[
              'group flex items-center gap-1 rounded-md px-1 py-0.5 text-xs outline-none',
              'focus-visible:ring-2 focus-visible:ring-primary-400/60',
              'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100',
              'data-[state=active]:font-medium data-[state=active]:text-neutral-900 dark:data-[state=active]:text-white',
            ]"
          >
            <!-- The number: solid for the page that shows, light for a done step. -->
            <span
              :class="[
                'size-4 shrink-0 grid place-items-center rounded-full text-[10px] font-medium tabular-nums',
                'group-data-[state=active]:bg-primary-500 group-data-[state=active]:text-white',
                step.done
                  ? 'bg-primary-100 text-primary-700 dark:bg-primary-900/60 dark:text-primary-200'
                  : 'bg-neutral-200/70 text-neutral-500 dark:bg-white/10 dark:text-neutral-400',
              ]"
            >{{ index + 1 }}</span>
            {{ step.label }}
          </TabsTrigger>
        </template>
      </TabsList>
      <!-- How far the pages are: one share for each step, frame by frame with the scroll. -->
      <div aria-hidden="true" :class="['h-0.5 overflow-hidden rounded-full', 'bg-neutral-200/70 dark:bg-white/10']">
        <div :style="{ width: `${progress * 100}%` }" :class="['h-full rounded-full', 'bg-primary-500 dark:bg-primary-400']" />
      </div>
      <!-- The track clips 4px outside the pages, and each page pads them back, so the hover outline of the send button
        (2px, 2px away) and a focus ring at the edge of a page still show. -->
      <div
        ref="track" :style="{ height }"
        :class="['-m-1 flex items-start snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]']"
      >
        <div
          v-for="(question, index) in questions"
          :key="index"
          role="tabpanel"
          :aria-label="question.header"
          :inert="page !== index"
          :class="['w-full shrink-0 snap-start p-1']"
        >
          <ReplyQuestion :question="question" :answer="answerOf(index)" :locked="!open" several :take="answer => take(index, answer)" />
        </div>
        <!-- The answers, each a way back to its question while they can change. -->
        <div
          role="tabpanel"
          :aria-label="t(`${KEY}.review`)"
          :inert="page !== reviewPage"
          :class="['w-full shrink-0 snap-start p-1 flex flex-col gap-1']"
        >
          <ReplyAnswerRow
            v-for="(question, index) in questions"
            :key="index"
            :title="answerOf(index) || '—'"
            :description="question.header"
            :selected="Boolean(sentAnswers && answerOf(index))"
            :readonly="!open"
            @select="show(index)"
          >
            <template #trailing>
              <span v-if="sentAnswers && answerOf(index)" aria-hidden="true" :class="['i-mingcute:check-line', 'text-sm text-primary-500 dark:text-primary-400']" />
              <span v-else-if="open" aria-hidden="true" :class="['i-mingcute:edit-2-line', 'text-sm text-neutral-400']" />
            </template>
          </ReplyAnswerRow>
          <!-- Once the answers went, or while they go, there is nothing to send, so the button is gone, not gray. -->
          <Button
            v-if="open"
            color="primary"
            variant="primary"
            size="sm"
            icon="i-mingcute:send-plane-line"
            :disabled="!anyPicked"
            :class="['mt-1 self-end']"
            @click="sendAnswers(picks)"
          >
            {{ t(`${KEY}.send-answers`) }}
          </Button>
        </div>
      </div>
    </TabsRoot>

    <ReplyQuestion v-else-if="questions[0]" :question="questions[0]" :answer="answerOf(0)" :locked="!open" :several="false" :take="answer => take(0, answer)" />
  </div>
</template>
