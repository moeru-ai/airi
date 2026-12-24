<script setup lang="ts">
import type { TerminalNotice } from '@proj-airi/stage-shared/terminal-approval'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import * as v from 'valibot'

import CardBodyFold from '../../../../libs/cards/parts/card-body-fold.vue'
import ChatNoticeCard from './notice-card.vue'

/**
 * The card of a Terminal notice. It is a record of one run, so it shows every field: the command and its directory, the
 * exit code and the duration, the output and the error output, and how much of the output the Host kept. The ids and
 * the text that the model read stay in the full report.
 */
const props = defineProps<{
  notice: TerminalNotice
  /** The text of the notice, as the model read it. */
  raw: string
}>()

const { t, locale } = useI18n()

// The Host passes the result of the run as the MCP server returned it. The server reports the run in `backendResult`.
const RunSchema = v.looseObject({
  structuredContent: v.optional(v.looseObject({
    backendResult: v.optional(v.looseObject({
      stdout: v.optional(v.string()),
      stderr: v.optional(v.string()),
      stdoutTruncated: v.optional(v.boolean()),
      stderrTruncated: v.optional(v.boolean()),
      stdoutOriginalLength: v.optional(v.number()),
      stderrOriginalLength: v.optional(v.number()),
      exitCode: v.optional(v.number()),
      durationMs: v.optional(v.number()),
      timedOut: v.optional(v.boolean()),
    })),
  })),
})

const run = computed(() => {
  const parsed = v.safeParse(RunSchema, props.notice.result)
  return parsed.success ? parsed.output.structuredContent?.backendResult : undefined
})

/** A duration in the units that read best: milliseconds under a second, seconds above. */
function durationText(milliseconds: number) {
  const seconds = milliseconds >= 1000
  return new Intl.NumberFormat(locale.value, {
    style: 'unit',
    unit: seconds ? 'second' : 'millisecond',
    unitDisplay: 'short',
    maximumFractionDigits: seconds && milliseconds < 10_000 ? 1 : 0,
  }).format(seconds ? milliseconds / 1000 : milliseconds)
}

const OUTCOME_ICONS: Record<TerminalNotice['status'], string> = {
  executed: 'i-tabler:check',
  failed: 'i-tabler:x',
  rejected: 'i-tabler:x',
  cancelled: 'i-tabler:x',
  expired: 'i-tabler:clock',
  unknown: 'i-tabler:help',
}

const outcome = computed(() => {
  const code = run.value?.exitCode
  const { status } = props.notice
  const text = status === 'executed'
    ? code === undefined ? t('stage.chat.notice.terminal.outcome.executed-plain') : t('stage.chat.notice.terminal.outcome.executed', { code })
    : status === 'failed'
      ? run.value?.timedOut && code !== undefined
        ? t('stage.chat.notice.terminal.outcome.timed-out', { code })
        : code === undefined ? t('stage.chat.notice.terminal.outcome.failed-plain') : t('stage.chat.notice.terminal.outcome.failed', { code })
      : {
          rejected: t('stage.chat.notice.terminal.outcome.rejected'),
          cancelled: t('stage.chat.notice.terminal.outcome.cancelled'),
          expired: t('stage.chat.notice.terminal.outcome.expired'),
          unknown: t('stage.chat.notice.terminal.outcome.unknown'),
        }[status]
  return { icon: OUTCOME_ICONS[status], text }
})

/** The fields of the run, label beside value, as in the approval card. */
const facts = computed(() => [
  ...(run.value?.exitCode === undefined ? [] : [{ label: t('stage.chat.notice.terminal.exit-code'), value: String(run.value.exitCode) }]),
  ...(run.value?.durationMs === undefined
    ? []
    : [{
        label: t('stage.chat.notice.terminal.duration'),
        value: run.value.timedOut ? t('stage.chat.notice.terminal.timed-out', { duration: durationText(run.value.durationMs) }) : durationText(run.value.durationMs),
      }]),
  ...(props.notice.error ? [{ label: t('stage.chat.notice.terminal.error'), value: props.notice.error }] : []),
])

/** The output streams, each with what the Host kept of it. */
const streams = computed(() => {
  const value = run.value
  if (!value)
    return []
  return [
    { key: 'stdout', label: t('stage.chat.notice.terminal.output'), text: value.stdout, truncated: value.stdoutTruncated, total: value.stdoutOriginalLength },
    { key: 'stderr', label: t('stage.chat.notice.terminal.error-output'), text: value.stderr, truncated: value.stderrTruncated, total: value.stderrOriginalLength },
  ].filter(stream => stream.text)
})

const ids = computed(() => [
  { label: t('stage.chat.notice.terminal.ids.session'), value: props.notice.sessionId },
  { label: t('stage.chat.notice.terminal.ids.turn'), value: props.notice.turnId },
  { label: t('stage.chat.notice.terminal.ids.call'), value: props.notice.toolCallId },
  { label: t('stage.chat.notice.terminal.ids.request'), value: props.notice.requestId },
  { label: t('stage.chat.notice.terminal.ids.action'), value: props.notice.actionId },
])

const fieldsClass = 'm-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 text-[11px] leading-4'
const labelClass = ['whitespace-nowrap', 'text-neutral-400 dark:text-neutral-500']
const valueClass = ['m-0 break-all', 'text-neutral-700 dark:text-neutral-200']
</script>

<template>
  <ChatNoticeCard icon="i-tabler:terminal-2" :title="t('stage.chat.notice.terminal.title')" :outcome="outcome">
    <!-- The command sits on the light fill of an inset row, with its directory under it, as in the approval card. -->
    <span :class="['flex flex-col gap-0.5 rounded-lg px-2.5 py-2', 'bg-neutral-50 dark:bg-white/4']">
      <CardBodyFold :body-class="['break-words text-xs font-medium whitespace-pre-wrap', 'text-neutral-800 dark:text-neutral-100']">{{ props.notice.command }}</CardBodyFold>
      <span :class="['break-all text-[11px]', 'text-neutral-400 dark:text-neutral-500']">{{ props.notice.effectiveCwd }}</span>
    </span>
    <dl v-if="facts.length" :class="fieldsClass">
      <template v-for="fact in facts" :key="fact.label">
        <dt :class="labelClass">
          {{ fact.label }}
        </dt>
        <dd :class="valueClass">
          {{ fact.value }}
        </dd>
      </template>
    </dl>
    <div v-for="stream in streams" :key="stream.key" :class="['flex flex-col gap-1']">
      <span :class="['text-[11px]', 'text-neutral-400 dark:text-neutral-500']">{{ stream.label }}</span>
      <!-- The body keeps the line height of the output, so four lines fold at the lines of the output. -->
      <CardBodyFold :frame-class="['rounded-lg px-2.5 py-2', 'bg-neutral-50 dark:bg-white/4']" :body-class="['text-[11px] leading-4']">
        <pre :class="['m-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-4', 'text-neutral-700 dark:text-neutral-200']">{{ stream.text }}</pre>
      </CardBodyFold>
      <span v-if="stream.truncated && stream.total !== undefined" :class="['text-[11px]', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('stage.chat.notice.terminal.truncated', { shown: stream.text!.length, total: stream.total }) }}
      </span>
    </div>

    <template #report>
      <dl :class="fieldsClass">
        <template v-for="id in ids" :key="id.label">
          <dt :class="labelClass">
            {{ id.label }}
          </dt>
          <dd :class="valueClass">
            {{ id.value }}
          </dd>
        </template>
      </dl>
      <pre :class="['m-0 max-h-36 overflow-y-auto rounded-lg px-2.5 py-2', 'whitespace-pre-wrap break-all font-mono text-[11px] leading-4', 'bg-white/70 text-neutral-600 dark:bg-black/20 dark:text-neutral-300']">{{ props.raw }}</pre>
    </template>
  </ChatNoticeCard>
</template>
