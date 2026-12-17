<script setup lang="ts">
import type { CardTimerView } from '../../../stores/chat/card-runtime'

import { AnimatedHeight } from '@proj-airi/ui'
import { computed, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import CardTimerRows from './card-timer-rows.vue'

import { LIST_ROW_TRANSITION, useListReorderMotion } from '../../../composables/use-list-reorder-motion'
import { timerRepeats } from './card-timers'

const props = withDefaults(defineProps<{
  timers: readonly CardTimerView[]
  /** Splits the timers into a group that repeats and a group that fires once. */
  grouped?: boolean
  /** Names the recipe of each timer, for a list of the timers of more than one recipe. */
  showRecipe?: boolean
  /** The smaller text of a card in the chat. */
  compact?: boolean
}>(), { grouped: true, showRecipe: true, compact: false })

const KEY = 'stage.chat.timers'

const { t } = useI18n()

const groups = computed(() => {
  const sorted = [...props.timers].sort((a, b) => a.at - b.at)
  if (!props.grouped)
    return [{ id: 'all', icon: '', timers: sorted }]
  return [
    { id: 'repeating', icon: 'i-mingcute:refresh-2-line', timers: sorted.filter(timerRepeats) },
    { id: 'once', icon: 'i-mingcute:alarm-2-line', timers: sorted.filter(timer => !timerRepeats(timer)) },
  ].filter(group => group.timers.length > 0)
})

// A group whose last row leaves fades where it is, and the group below it moves up.
const box = useTemplateRef<HTMLElement>('box')
const { holdLeavingItem } = useListReorderMotion({
  list: () => box.value?.querySelector('[data-timer-groups]'),
  keys: () => groups.value.map(group => group.id),
  keyOf: item => item.dataset.timerGroup,
})
</script>

<template>
  <AnimatedHeight>
    <div ref="box">
      <p v-if="props.timers.length === 0" :class="['px-1 py-2', 'text-sm', 'text-neutral-500 dark:text-neutral-400']">
        {{ t(`${KEY}.empty`) }}
      </p>
      <TransitionGroup
        v-else
        v-bind="LIST_ROW_TRANSITION"
        tag="div"
        data-timer-groups
        :class="['relative flex flex-col', props.compact ? 'gap-2' : 'gap-3']"
        @before-leave="holdLeavingItem"
      >
        <section v-for="group in groups" :key="group.id" :data-timer-group="group.id" :class="['flex flex-col', 'gap-1.5']">
          <h3
            v-if="props.grouped"
            :class="['m-0 flex items-center', 'gap-1', 'px-1', 'text-xs font-normal', 'text-neutral-500 dark:text-neutral-400']"
          >
            <span :class="[group.icon, 'text-sm']" aria-hidden="true" />
            {{ t(`${KEY}.groups.${group.id}`) }}
          </h3>
          <CardTimerRows :timers="group.timers" :show-recipe="props.showRecipe" :compact="props.compact" />
        </section>
      </TransitionGroup>
    </div>
  </AnimatedHeight>
</template>
