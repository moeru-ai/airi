<script setup lang="ts">
import type { DiffRow } from './text-diff'

import { TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { diffBlocksOf } from './text-diff'

const props = defineProps<{
  /** Without it, `after` shows as it is. */
  before?: string
  after: string
  code?: boolean
}>()

const { t } = useI18n()
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)
const blocks = computed(() => diffBlocksOf(props.before, props.after, props.code))
const plain = computed(() => props.before === undefined)
/** The indexes of the runs of unchanged rows that the owner opened. */
const opened = ref(new Set<number>())

const MARK_TAGS = { same: 'span', added: 'ins', removed: 'del' } as const
const MARK_CLASSES = {
  same: '',
  added: 'rounded-[3px] box-decoration-clone no-underline bg-primary-500/20 dark:bg-primary-400/25',
  removed: 'mr-0.5 rounded-[3px] box-decoration-clone line-through bg-neutral-200 text-neutral-500 dark:bg-neutral-700/70 dark:text-neutral-400',
}
/** A line of code has the fill of its side, so a word in it takes a stronger one. */
const CODE_MARK_CLASSES = {
  same: '',
  added: 'rounded-[3px] box-decoration-clone no-underline bg-primary-500/25 dark:bg-primary-400/30',
  removed: 'rounded-[3px] box-decoration-clone no-underline bg-neutral-300/80 dark:bg-neutral-700',
}

function marksOf(row: DiffRow) {
  if (row.kind === 'changed')
    return row.marks
  return row.marks ?? [{ kind: props.code ? 'same' as const : row.kind, text: row.text }]
}

/** A wrapped line of code hangs two characters under its own start. */
function hangOf(row: DiffRow) {
  if (!props.code || row.kind === 'changed')
    return undefined
  const indent = row.text.length - row.text.trimStart().length + 2
  return { paddingLeft: `${indent}ch`, textIndent: `-${indent}ch` }
}
</script>

<template>
  <div :class="['overflow-hidden rounded-lg py-2', 'bg-neutral-100 dark:bg-neutral-900/60', code ? 'font-mono text-xs leading-relaxed' : 'text-sm leading-relaxed']">
    <template v-for="(block, blockIndex) in blocks" :key="blockIndex">
      <TransitionVertical :duration="edgeDuration">
        <div v-if="!block.hidden || opened.has(blockIndex)">
          <div
            v-for="(row, index) in block.rows"
            :key="index"
            :class="[
              'flex min-h-[1.625em] px-3', 'whitespace-pre-wrap break-words',
              row.kind === 'same' && !plain ? 'text-neutral-500 dark:text-neutral-400' : 'text-neutral-800 dark:text-neutral-100',
              code && row.kind === 'added' ? 'bg-primary-500/10 dark:bg-primary-400/12' : '',
              code && row.kind === 'removed' ? 'bg-neutral-200/70 text-neutral-500! dark:bg-neutral-800/60 dark:text-neutral-400!' : '',
            ]"
          >
            <span v-if="code && !plain" :class="['w-4 shrink-0 select-none', row.kind === 'added' ? 'text-primary-600 dark:text-primary-300' : 'text-neutral-400 dark:text-neutral-500']" aria-hidden="true">{{ row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : '' }}</span>
            <!-- The template puts no white space between the marks, because the text keeps every space. -->
            <span :style="hangOf(row)" :class="['min-w-0 flex-1', '[overflow-wrap:anywhere]']"><component :is="MARK_TAGS[mark.kind]" v-for="(mark, markIndex) in marksOf(row)" :key="markIndex" :class="(code ? CODE_MARK_CLASSES : MARK_CLASSES)[mark.kind]">{{ mark.text }}</component></span>
          </div>
        </div>
      </TransitionVertical>
      <TransitionVertical :duration="edgeDuration">
        <div v-if="block.hidden && !opened.has(blockIndex)">
          <button
            type="button"
            :class="[
              'w-full flex items-center gap-1.5 px-3 py-1', 'font-sans text-xs',
              'text-neutral-400 dark:text-neutral-500',
              'hover:bg-neutral-200/70 hover:text-neutral-700 dark:hover:bg-neutral-800/70 dark:hover:text-neutral-200',
              'focus-visible:outline-2 focus-visible:outline-primary-400 focus-visible:-outline-offset-2',
            ]"
            @click="opened.add(blockIndex)"
          >
            <span :class="['i-mingcute:unfold-vertical-line', 'text-sm']" aria-hidden="true" />
            {{ t('settings.pages.modules.memory-long-term.recipes.history.unchanged', { count: block.rows.length }) }}
          </button>
        </div>
      </TransitionVertical>
    </template>
  </div>
</template>
