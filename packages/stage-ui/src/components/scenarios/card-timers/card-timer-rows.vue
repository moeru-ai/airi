<script setup lang="ts">
import type { CardTimerView } from '../../../stores/chat/card-runtime'

import { errorMessageFrom } from '@moeru/std'
import { AnimatedHeight, Button } from '@proj-airi/ui'
import { useIntervalFn, useNow } from '@vueuse/core'
import { differenceInMinutes } from 'date-fns'
import { millisecondsInHour, millisecondsInSecond } from 'date-fns/constants'
import { ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import { useCardTimerLabels } from '../../../composables/use-card-timer-labels'
import { LIST_ROW_TRANSITION, useListReorderMotion } from '../../../composables/use-list-reorder-motion'
import { timerRepeats, useCardRuntimeStore } from '../../../stores/chat/card-runtime'
import { useChatSessionStore } from '../../../stores/chat/session-store'
import { useRecipesStore } from '../../../stores/recipes'

const props = defineProps<{
  timers: readonly CardTimerView[]
  showRecipe: boolean
  onCard: boolean
  /** The rows show the timers without a stop, for example on the card of an archived chat. */
  readonly?: boolean
}>()

const { t, locale } = useI18n()

const stalledLabels = {
  missed: () => t('stage.chat.timers.stalled.missed'),
  failed: () => t('stage.chat.timers.stalled.failed'),
  character: () => t('stage.chat.timers.stalled.character'),
}
const runtime = useCardRuntimeStore()
const sessions = useChatSessionStore()
const recipes = useRecipesStore()
const { whenOf } = useCardTimerLabels()
// "Tomorrow" turns into "today", and "in 4 minutes" counts down, so the rows read the clock twice a minute.
const now = useNow({ scheduler: cb => useIntervalFn(cb, 30 * millisecondsInSecond) })

/**
 * The first line: the words of a repeating timer, or else when it fires. A timer that waits for the owner shows the
 * next time that waits, because it fires no more itself.
 */
function titleOf(timer: CardTimerView) {
  if (timer.asking)
    return timer.asking.every ?? whenOf(timer.asking.at, now.value.getTime())
  return timerRepeats(timer) && timer.every ? timer.every : whenOf(timer.at, now.value.getTime())
}

/** A short mark after the title: why a stalled timer waits, that a next time waits for the owner, or how soon it fires. */
function markOf(timer: CardTimerView) {
  if (timer.stalled)
    return stalledLabels[timer.stalled]()
  if (timer.asking)
    return t('stage.chat.timers.waiting')
  const left = timer.at - now.value.getTime()
  if (left <= 0 || left > millisecondsInHour)
    return undefined
  return new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto' }).format(differenceInMinutes(timer.at, now.value, { roundingMethod: 'ceil' }), 'minute')
}

/**
 * The second line: the recipe, the text of the card, the next time, the last miss, the other timers that a stop of
 * this one stops, and the conversation.
 */
function detailsOf(timer: CardTimerView) {
  const title = sessions.sessionMetas[timer.sessionId]?.title
  const others = timer.stopsWith?.length ?? 0
  return [
    props.showRecipe ? recipes.recipes.find(recipe => recipe.id === timer.recipeId)?.name : undefined,
    timer.text,
    timerRepeats(timer) && timer.every && !timer.stalled && !timer.asking ? t('stage.chat.timers.next', { when: whenOf(timer.at, now.value.getTime()) }) : undefined,
    timer.missed !== undefined && timer.stalled !== 'missed' ? t('stage.chat.timers.missed', { when: whenOf(timer.missed, now.value.getTime()) }) : undefined,
    // A stop and a removal both end the chain, so every row names the other timers that go with it.
    others ? t('stage.chat.timers.stops-with', { count: others }, others) : undefined,
    title ? t('stage.chat.timers.in', { title }) : undefined,
  ].filter(Boolean).join(' · ')
}

/** The keys of the timers whose stop runs, so their buttons wait and take no second press. */
const stopping = ref<string[]>([])

/**
 * Stops a timer and says what went wrong. The row leaves the list when the stop lands, so a problem shows as a
 * notification: no window runs the timers, or the card of the timer failed on the stop and still shows the old state.
 */
async function stop(key: string) {
  if (stopping.value.includes(key))
    return
  stopping.value = [...stopping.value, key]
  try {
    const result = await runtime.stopTimer(key)
    if (result.status === 'not-running')
      toast.error(t('stage.chat.timers.stop-not-running'))
    else if (result.status === 'stopped' && result.card === 'failed')
      toast.warning(t('stage.chat.timers.stop-failed'))
  }
  catch (error) {
    toast.error(t('stage.chat.timers.stop-not-running'), { description: errorMessageFrom(error) })
  }
  finally {
    stopping.value = stopping.value.filter(each => each !== key)
  }
}

const box = useTemplateRef<{ $el: HTMLElement }>('box')
const { holdLeavingItem } = useListReorderMotion({
  list: () => box.value?.$el.querySelector('ul'),
  keys: () => props.timers.map(timer => timer.key),
  keyOf: item => item.dataset.timerKey,
})
</script>

<template>
  <!-- The fill follows the rows as they move. On a card, the card is the fill. -->
  <AnimatedHeight ref="box" :class="props.onCard ? [] : ['rounded-lg', 'bg-neutral-100 dark:bg-neutral-900/60']">
    <TransitionGroup
      v-bind="LIST_ROW_TRANSITION"
      tag="ul"
      :class="['relative m-0 list-none flex flex-col', props.onCard ? 'gap-2.5' : 'gap-1 p-1.5']"
      @before-leave="holdLeavingItem"
    >
      <li
        v-for="timer in props.timers"
        :key="timer.key"
        :data-timer-key="timer.key"
        :class="['flex items-center', 'gap-3', props.onCard ? 'px-0.5' : 'px-2 py-1.5']"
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
          v-if="!props.readonly"
          size="sm"
          :icon="timer.stalled ? 'i-mingcute:close-line' : 'i-mingcute:stop-circle-line'"
          :label="timer.stalled ? t('stage.chat.timers.remove') : t('stage.chat.timers.stop')"
          :loading="stopping.includes(timer.key)"
          @click="stop(timer.key)"
        />
      </li>
    </TransitionGroup>
  </AnimatedHeight>
</template>
