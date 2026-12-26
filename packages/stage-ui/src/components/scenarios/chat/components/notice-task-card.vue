<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import CardBodyFold from '../../../../libs/cards/parts/card-body-fold.vue'
import ChatNoticeCard from './notice-card.vue'

import { TOOL_ICONS } from '../../../../tools/icons'
import { MarkdownRenderer } from '../../../markdown'

/**
 * The card of a background task notice. The owner reads the report of the task, so the card shows it as a reply shows
 * text. The text that the model read stays in the full report.
 */
const props = defineProps<{
  /** The name of the recipe that the task ran. */
  name: string
  /** Whether the task finished. A notice in a format that this card does not know leaves it out. */
  ok?: boolean
  report: string
  /** The text of the notice, as the model read it. */
  raw: string
}>()

const { t } = useI18n()

const outcome = computed(() => props.ok === undefined
  ? undefined
  : props.ok
    ? { icon: 'i-tabler:check', text: t('stage.chat.background-tasks.status.done') }
    : { icon: 'i-tabler:x', text: t('stage.chat.background-tasks.status.failed') })
</script>

<template>
  <ChatNoticeCard :icon="TOOL_ICONS.recipe" :title="props.name" :subtitle="t('stage.chat.notice.task.subtitle')" :outcome="outcome">
    <CardBodyFold :body-class="['text-xs leading-4.5', 'text-neutral-700 dark:text-neutral-200']">
      <!-- The report keeps its lists and headings, as the demo of the card shows them. -->
      <MarkdownRenderer
        :content="props.report"
        :class="[
          '[&>*+*]:mt-1.5',
          '[&_ul]:list-disc [&_ul]:ps-4 [&_ol]:list-decimal [&_ol]:ps-4',
          '[&_:is(h1,h2,h3,h4,h5,h6,strong)]:font-semibold',
          '[&_:is(h1,h2,h3,h4,h5,h6)]:text-neutral-800 dark:[&_:is(h1,h2,h3,h4,h5,h6)]:text-neutral-100',
        ]"
      />
    </CardBodyFold>

    <template #report>
      <pre :class="['m-0 max-h-36 overflow-y-auto rounded-lg px-2.5 py-2', 'whitespace-pre-wrap break-all font-mono text-[11px] leading-4', 'bg-white/70 text-neutral-600 dark:bg-black/20 dark:text-neutral-300']">{{ props.raw }}</pre>
    </template>
  </ChatNoticeCard>
</template>
