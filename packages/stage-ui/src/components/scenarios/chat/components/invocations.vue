<script setup lang="ts">
import type { ChatInvokedRecipe } from '@proj-airi/core-agent'

import { decisionOptions } from '@proj-airi/core-agent'
import { useI18n } from 'vue-i18n'

import HitPill from './hit-pill.vue'
import ToolCallScrollArea from './tool-call-scroll-area.vue'

import { RECIPE_ICONS } from '../../../../tools/icons'

/**
 * The recipes that the owner invoked with a message, with `/` and a name. They show under the owner's message, because
 * the owner called them. The calls that the model makes show in the combo of the reply instead.
 */
const props = withDefaults(defineProps<{
  invocations: readonly ChatInvokedRecipe[]
  align?: 'start' | 'end'
  /** How the pills paint their background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
}>(), {
  align: 'end',
  surface: 'translucent',
})

const { t } = useI18n()
const KEY = 'stage.chat.invoked-recipe'

/**
 * The answers of a decision with what each one means, in the words of the owner.
 * They carry the ids that the judgment shows the model: yes and no, or option numbers from 1.
 */
function answersOf(question: Extract<ChatInvokedRecipe, { kind: 'decision' }>['question']) {
  return decisionOptions(question).map(option => ({
    label: question.type === 'noul' ? t(`${KEY}.${option.id}`) : option.id,
    meaning: option.meaning,
  }))
}
</script>

<template>
  <div :class="['flex flex-col gap-1.5', props.align === 'end' ? 'items-end' : 'items-start']">
    <template v-for="(entry, index) in props.invocations" :key="index">
      <HitPill v-if="entry.kind === 'decision'" :align="props.align" :icons="[RECIPE_ICONS.decision]" :surface="props.surface">
        <template #label>
          {{ t(`${KEY}.decision`, { name: entry.name }) }}
        </template>
        <dl :class="['m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg px-2.5 py-2 text-xs', 'bg-white/75 dark:bg-neutral-800/60']">
          <dt :class="['text-neutral-500 dark:text-neutral-400']">
            {{ t(`${KEY}.question`) }}
          </dt>
          <dd :class="['m-0 whitespace-pre-wrap break-words']">
            {{ entry.question.instructions }}
          </dd>
          <template v-for="answer in answersOf(entry.question)" :key="answer.label">
            <dt :class="['text-neutral-500 dark:text-neutral-400']">
              {{ answer.label }}
            </dt>
            <dd :class="['m-0 break-words']">
              {{ answer.meaning }}
            </dd>
          </template>
        </dl>
      </HitPill>
      <!-- A background recipe runs on its own, and the task list follows it, so its pill does not unfold. -->
      <HitPill v-else-if="entry.kind === 'background'" :align="props.align" :icons="[RECIPE_ICONS.instructions]" :surface="props.surface">
        <template #label>
          {{ t(`${KEY}.background`, { name: entry.name }) }}
        </template>
      </HitPill>
      <HitPill v-else :align="props.align" :icons="[RECIPE_ICONS.instructions]" :surface="props.surface">
        <template #label>
          {{ t(`${KEY}.steps`, { name: entry.name }) }}
        </template>
        <div :class="['rounded-lg px-2.5 py-2 text-xs', 'bg-white/75 dark:bg-neutral-800/60']">
          <ToolCallScrollArea>
            <p :class="['m-0 whitespace-pre-wrap break-words']">
              {{ entry.instructions }}
            </p>
            <!-- What the host read from the code of the cards comes with the manual, so it shows under it. -->
            <p v-if="entry.reference" :class="['m-0 mt-2 whitespace-pre-wrap break-words', 'text-neutral-500 dark:text-neutral-400']">
              {{ entry.reference }}
            </p>
          </ToolCallScrollArea>
        </div>
      </HitPill>
    </template>
  </div>
</template>
