<script setup lang="ts">
import type { JudgeResult } from '../../../../tools/judge-recipe'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import HitPill from './hit-pill.vue'

import { RECIPE_ICONS } from '../../../../tools/icons'

/**
 * The answer of a judgment and what follows it, for example another recipe. A question that went back to the character
 * says so, and a call that went wrong shows why.
 */
const props = defineProps<{
  outcome: JudgeResult
}>()

const { t } = useI18n()

const recipeLabels = {
  steps: (params: { name: string }) => t('stage.chat.judgment-tool-call.recipe-steps', params),
  decision: (params: { name: string }) => t('stage.chat.judgment-tool-call.recipe-decision', params),
  background: (params: { name: string }) => t('stage.chat.judgment-tool-call.recipe-background', params),
}

/** What follows the answer. Another recipe shows as a hit, the way the chat shows a recipe call. */
const follow = computed(() => {
  if (props.outcome.status !== 'judged')
    return undefined
  const value = props.outcome.follow
  switch (value.kind) {
    case 'recipe':
      return { icon: value.mode === 'decision' ? RECIPE_ICONS.decision : RECIPE_ICONS.instructions, text: recipeLabels[value.mode]({ name: value.name }) }
    case 'hint':
      return { text: t('stage.chat.judgment-tool-call.hint', { text: value.text }) }
    default:
      return { text: value.kind === 'reply' ? t('stage.chat.judgment-tool-call.reply') : t('stage.chat.judgment-tool-call.stay-quiet') }
  }
})
</script>

<template>
  <div :class="['flex flex-col gap-1.5 rounded-lg px-2.5 py-2 text-xs', 'bg-white/75 dark:bg-neutral-800/60']">
    <dl v-if="props.outcome.status === 'judged' && follow" :class="['m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5']">
      <dt :class="['text-neutral-500 dark:text-neutral-400']">
        {{ t('stage.chat.judgment-tool-call.answer') }}
      </dt>
      <dd :class="['m-0 break-words']">
        {{ props.outcome.answer }}
      </dd>
      <dt :class="['text-neutral-500 dark:text-neutral-400']">
        {{ t('stage.chat.judgment-tool-call.next') }}
      </dt>
      <dd :class="['m-0 min-w-0']">
        <HitPill v-if="follow.icon" :icons="[follow.icon]">
          <template #label>
            {{ follow.text }}
          </template>
        </HitPill>
        <span v-else :class="['break-words']">{{ follow.text }}</span>
      </dd>
    </dl>
    <p v-else-if="props.outcome.status === 'reread'" :class="['m-0 flex items-start gap-1.5']">
      <span :class="['i-mingcute:refresh-2-line', 'mt-0.5 shrink-0 text-neutral-500 dark:text-neutral-400']" aria-hidden="true" />
      <span :class="['min-w-0 break-words']">{{ t('stage.chat.judgment-tool-call.reread') }}</span>
    </p>
    <p v-else-if="props.outcome.status === 'invalid'" :class="['m-0 flex items-start gap-1.5']">
      <span :class="['i-mingcute:close-circle-line', 'mt-0.5 shrink-0 text-red-500 dark:text-red-400']" aria-hidden="true" />
      <span :class="['min-w-0 break-words']">{{ props.outcome.reason }}</span>
    </p>
  </div>
</template>
