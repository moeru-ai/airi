<script setup lang="ts">
import type { ChatSlicesChoices } from '../../../../types/chat'

import { Button } from '@proj-airi/ui'
import { useTimeoutFn } from '@vueuse/core'
import { TabsList, TabsRoot, TabsTrigger } from 'reka-ui'
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import ReplyAnswerRow from './reply-answer-row.vue'
import ReplyQuestion from './reply-question.vue'

import { useScrollStrip } from '../../../../libs/cards/parts/use-scroll-strip'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useReplyActions } from '../composables/use-reply-actions'

/**
 * The questions that a reply asks the owner, under the reply. Each question has answers to pick, and one line takes an
 * answer of the owner's own.
 *
 * - One question: a pick sends its answer at once.
 * - Several questions: one page for each question, in their order, and a summary page after them that sends every
 *   answer in one message, one line for each header. The pages scroll as one row, so a pick, a header, and a swipe all
 *   move it, and a jump over several questions passes the pages between. The headers stand in their order with their
 *   numbers, and a bar under them fills with the scroll.
 *
 * A picked answer stays in view, selected, for the 150ms of its color change, and then the next question comes. The
 * reply keeps the answers as soon as the chat stores the message of the owner, and the summary shows them with checks.
 * The questions lock once the owner has written after the reply, also without answering them.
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
/** The page after the questions. Only several questions have it. */
const summaryPage = computed(() => questions.value.length)

/** The answers that the owner picked or wrote so far, one for each question. */
const picks = ref<string[]>(questions.value.map(() => ''))
// The reply locks while the answers go, so the send controls hide then, and come back when the send failed.
const open = computed(() => !locked.value && !sentAnswers.value)
const allPicked = computed(() => picks.value.every(item => item.trim()))

const track = useTemplateRef<HTMLElement>('track')
// Questions with sent answers open on their summary.
const { position, index: page, height, show } = useScrollStrip(track, () => summaryPage.value + 1, () => sentAnswers.value ? summaryPage.value : 0)
/** The share of the pages that the owner has reached, from the scroll: a question or the summary is one share. */
const progress = computed(() => Math.min(Math.max((position.value + 1) / (summaryPage.value + 1), 0), 1))
// The selected header is the page that the row shows. Picking a header only scrolls the row.
const tab = computed({
  get: () => page.value,
  set: (value: number) => show(value),
})

function answerOf(index: number) {
  return sentAnswers.value?.[index] ?? picks.value[index] ?? ''
}

/** Sends the answers in one message. Resolves whether the chat took it. */
async function sendAnswers(answers: string[]) {
  // The message renders as Markdown, which joins plain lines, so each answer is a list item.
  const text = several.value
    ? questions.value.map((question, index) => `- ${t(`${KEY}.answer-line`, { header: question.header, answer: answers[index] })}`).join('\n')
    : answers[0]!
  const sessionId = await send(text)
  // A synced action clones its arguments to the window that runs it, and a reactive array does not clone.
  if (sessionId && props.messageId)
    await sessions.storeQuestionAnswers(sessionId, props.messageId, props.choicesIndex, [...answers])
  return Boolean(sessionId)
}

/** The question of the last pick. The next page comes after it. */
const pickedIndex = ref(-1)
// 150ms is the color change of the selected row (`ListItemButton`), so the owner sees the pick land before it leaves.
const { start: moveOnSoon } = useTimeoutFn(() => {
  // A header that the owner opened meanwhile wins over the page after the pick.
  if (page.value !== pickedIndex.value)
    return
  // The next question without an answer comes. With every question answered, the summary comes.
  const next = picks.value.findIndex((item, other) => other > pickedIndex.value && !item)
  const first = picks.value.findIndex(item => !item)
  if (next >= 0)
    show(next)
  else if (first >= 0)
    show(first)
  else
    show(summaryPage.value)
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
      <!-- The headers in their order. A header takes the owner to its question. -->
      <TabsList :class="['flex flex-wrap items-center gap-x-1 gap-y-1']">
        <template v-for="(question, index) in questions" :key="index">
          <span v-if="index > 0" aria-hidden="true" :class="['i-tabler:chevron-right', 'text-xs text-neutral-300 dark:text-neutral-600']" />
          <TabsTrigger
            :value="index"
            :class="[
              'group flex items-center gap-1 rounded-md px-1 py-0.5 text-xs outline-none',
              'focus-visible:ring-2 focus-visible:ring-primary-400/60',
              'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100',
              'data-[state=active]:font-medium data-[state=active]:text-neutral-900 dark:data-[state=active]:text-white',
            ]"
          >
            <!-- The number: solid for the question that shows, light for an answered one. -->
            <span
              :class="[
                'size-4 shrink-0 grid place-items-center rounded-full text-[10px] font-medium tabular-nums',
                'group-data-[state=active]:bg-primary-500 group-data-[state=active]:text-white',
                answerOf(index)
                  ? 'bg-primary-100 text-primary-700 dark:bg-primary-900/60 dark:text-primary-200'
                  : 'bg-neutral-200/70 text-neutral-500 dark:bg-white/10 dark:text-neutral-400',
              ]"
            >{{ index + 1 }}</span>
            {{ question.header }}
          </TabsTrigger>
        </template>
      </TabsList>
      <!-- How far the pages are: one share for each question and one for the summary, frame by frame with the scroll. -->
      <div aria-hidden="true" :class="['h-0.5 overflow-hidden rounded-full', 'bg-neutral-200/70 dark:bg-white/10']">
        <div :style="{ width: `${progress * 100}%` }" :class="['h-full rounded-full', 'bg-primary-500 dark:bg-primary-400']" />
      </div>
      <div
        ref="track" :style="{ height }"
        :class="['flex items-start snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]']"
      >
        <div
          v-for="(question, index) in questions"
          :key="index"
          role="tabpanel"
          :aria-label="question.header"
          :inert="page !== index"
          :class="['w-full shrink-0 snap-start']"
        >
          <ReplyQuestion :question="question" :answer="answerOf(index)" :locked="!open" several :take="answer => take(index, answer)" />
        </div>
        <!-- Every question has an answer: the answers, each a way back to its question while they can change. -->
        <div :inert="page !== summaryPage" :class="['w-full shrink-0 snap-start flex flex-col gap-1']">
          <ReplyAnswerRow
            v-for="(question, index) in questions"
            :key="index"
            :title="answerOf(index) || '—'"
            :description="question.header"
            :selected="Boolean(sentAnswers)"
            :readonly="!open"
            @select="show(index)"
          >
            <template #trailing>
              <span v-if="sentAnswers" aria-hidden="true" :class="['i-mingcute:check-line', 'text-sm text-primary-500 dark:text-primary-400']" />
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
            :disabled="!allPicked"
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
