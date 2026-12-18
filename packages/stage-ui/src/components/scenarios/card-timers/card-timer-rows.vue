<script setup lang="ts">
import type { CardTimerView } from '../../../stores/chat/card-runtime'

import { AnimatedHeight, Button } from '@proj-airi/ui'
import { useNow } from '@vueuse/core'
import { millisecondsInHour, millisecondsInMinute, millisecondsInSecond } from 'date-fns/constants'
import { useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import { useCardTimerLabels } from '../../../composables/use-card-timer-labels'
import { LIST_ROW_TRANSITION, useListReorderMotion } from '../../../composables/use-list-reorder-motion'
import { useCardRuntimeStore } from '../../../stores/chat/card-runtime'
import { useChatSessionStore } from '../../../stores/chat/session-store'
import { useRecipesStore } from '../../../stores/recipes'
import { timerRepeats } from './card-timers'

const props = defineProps<{
  timers: readonly CardTimerView[]
  showRecipe: boolean
  onCard: boolean
}>()

const KEY = 'stage.chat.timers'

const { t, locale } = useI18n()
const runtime = useCardRuntimeStore()
const sessions = useChatSessionStore()
const recipes = useRecipesStore()
const { whenOf } = useCardTimerLabels()
// "Tomorrow" turns into "today", and "in 4 minutes" counts down, so the rows read the clock twice a minute.
const now = useNow({ interval: 30 * millisecondsInSecond })

/** The first line: the words of a repeating timer, or else when it fires. */
function titleOf(timer: CardTimerView) {
  return timerRepeats(timer) && timer.every ? timer.every : whenOf(timer.at, now.value.getTime())
}

/** A short mark after the title: why a stalled timer waits, or how soon a timer within the hour fires. */
function markOf(timer: CardTimerView) {
  if (timer.stalled)
    return t(`${KEY}.stalled.${timer.stalled}`)
  const left = timer.at - now.value.getTime()
  if (left <= 0 || left > millisecondsInHour)
    return undefined
  return new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto' }).format(Math.ceil(left / millisecondsInMinute), 'minute')
}

/** The second line: the recipe, the text of the card, the next time, the last miss, and the conversation. */
function detailsOf(timer: CardTimerView) {
  const title = sessions.sessionMetas[timer.sessionId]?.title
  return [
    props.showRecipe ? recipes.recipes.find(recipe => recipe.id === timer.recipeId)?.name : undefined,
    timer.text,
    timerRepeats(timer) && timer.every && !timer.stalled ? t(`${KEY}.next`, { when: whenOf(timer.at, now.value.getTime()) }) : undefined,
    timer.missed !== undefined && timer.stalled !== 'missed' ? t(`${KEY}.missed`, { when: whenOf(timer.missed, now.value.getTime()) }) : undefined,
    title ? t(`${KEY}.in`, { title }) : undefined,
  ].filter(Boolean).join(' · ')
}

const box = useTemplateRef<{ $el: HTMLElement }>('box')
const { holdLeavingItem } = useListReorderMotion({
  list: () => box.value?.$el.querySelector('ul'),
  keys: () => props.timers.map(timer => timer.key),
  keyOf: item => item.dataset.timerKey,
})
</script>

<template>
  <!-- The fill moves its bottom edge with the rows below a row that leaves, on the same curve. On a card, the card is the
       fill. -->
  <AnimatedHeight ref="box" :class="props.onCard ? [] : ['rounded-xl', 'bg-neutral-100 dark:bg-neutral-800/70']">
    <TransitionGroup
      v-bind="LIST_ROW_TRANSITION"
      tag="ul"
      :class="['relative m-0 list-none', props.onCard ? 'flex flex-col gap-2.5' : 'p-1']"
      @before-leave="holdLeavingItem"
    >
      <li
        v-for="timer in props.timers"
        :key="timer.key"
        :data-timer-key="timer.key"
        :class="['flex items-center', 'gap-3', props.onCard ? 'px-0.5' : 'rounded-lg px-3 py-2']"
      >
        <div :class="['min-w-0 flex flex-1 flex-col', 'gap-0.5']">
          <span :class="['flex items-baseline', 'gap-1.5', props.onCard ? 'text-[13px]' : 'text-sm', 'font-medium', 'text-neutral-800 dark:text-neutral-100']">
            <span :class="['truncate']">{{ titleOf(timer) }}</span>
            <span v-if="markOf(timer)" :class="['shrink-0', 'text-[11px] font-normal', timer.stalled ? 'text-amber-600 dark:text-amber-400' : 'text-neutral-500 dark:text-neutral-400']">
              {{ markOf(timer) }}
            </span>
          </span>
          <span :class="['truncate', props.onCard ? 'text-[11px]' : 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ detailsOf(timer) }}
          </span>
        </div>
        <Button
          size="sm"
          :icon="timer.stalled ? 'i-mingcute:close-line' : 'i-mingcute:stop-circle-line'"
          :label="timer.stalled ? t(`${KEY}.remove`) : t(`${KEY}.stop`)"
          @click="runtime.stopTimer(timer.key)"
        />
      </li>
    </TransitionGroup>
  </AnimatedHeight>
</template>
