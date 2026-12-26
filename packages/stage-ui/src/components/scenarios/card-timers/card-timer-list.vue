<script setup lang="ts">
import type { CardTimerView } from '../../../stores/chat/card-runtime'

import { Alert, AnimatedHeight, Button, Skeleton } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, ref, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

import CardTimerRows from './card-timer-rows.vue'

import { LIST_ROW_TRANSITION, useListReorderMotion } from '../../../composables/use-list-reorder-motion'
import { timerRepeats, useCardRuntimeStore } from '../../../stores/chat/card-runtime'

const props = withDefaults(defineProps<{
  timers: readonly CardTimerView[]
  /** Splits the timers into a group that repeats and a group that fires once. */
  grouped?: boolean
  /** Names the recipe of each timer, for a list of the timers of more than one recipe. */
  showRecipe?: boolean
  /**
   * The list of a card in the chat. The card is the surface, so the rows sit on it apart by space, with smaller text
   * and no fill of their own. A list on a page keeps its rows on a fill.
   */
  onCard?: boolean
  /** The rows show the timers without a stop, for example on the card of an archived chat. */
  readonly?: boolean
}>(), { grouped: true, showRecipe: true, onCard: false, readonly: false })

const { t } = useI18n()
// Until a context reads the timers after a start, the list holds one row of skeleton in place of "no timers". A start
// that fails shows its reason with a retry in place of the skeleton.
const runtime = useCardRuntimeStore()
const { timersReady, timersProblem } = storeToRefs(runtime)
const reducedMotion = usePreferredReducedMotion()
const retrying = ref(false)

async function retry() {
  retrying.value = true
  try {
    await runtime.retryTimers()
  }
  finally {
    retrying.value = false
  }
}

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
      <!-- The empty state is an item of the list, so the last group fades where it is while the empty state fades in. -->
      <TransitionGroup
        v-bind="LIST_ROW_TRANSITION"
        tag="div"
        data-timer-groups
        :class="['relative flex flex-col', props.onCard ? 'gap-3.5' : 'gap-3']"
        @before-leave="holdLeavingItem"
      >
        <Alert v-if="timersProblem" key="failed" tone="danger" :title="t('stage.chat.timers.failed')">
          {{ timersProblem }}
          <template #actions>
            <Button size="sm" variant="secondary" :loading="retrying" @click="retry">
              {{ t('stage.chat.timers.retry') }}
            </Button>
          </template>
        </Alert>
        <Skeleton
          v-else-if="props.timers.length === 0 && !timersReady"
          key="loading"
          :animation="reducedMotion === 'reduce' ? 'none' : 'pulse'"
          :class="['w-full', props.onCard ? 'h-9 rounded-md' : 'h-13 rounded-lg']"
        />
        <p v-else-if="props.timers.length === 0" key="empty" :class="['m-0', props.onCard ? 'px-0.5 py-1' : 'px-1 py-2', 'text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('stage.chat.timers.empty') }}
        </p>
        <section v-for="group in groups" :key="group.id" :data-timer-group="group.id" :class="['flex flex-col', 'gap-1.5']">
          <h3
            v-if="props.grouped"
            :class="['m-0 flex items-center', 'gap-1', props.onCard ? 'px-0.5' : 'px-1', 'text-xs font-normal', 'text-neutral-500 dark:text-neutral-400']"
          >
            <span :class="[group.icon, 'text-sm']" aria-hidden="true" />
            {{ group.id === 'repeating' ? t('stage.chat.timers.groups.repeating') : t('stage.chat.timers.groups.once') }}
          </h3>
          <CardTimerRows :timers="group.timers" :show-recipe="props.showRecipe" :on-card="props.onCard" :readonly="props.readonly" />
        </section>
      </TransitionGroup>
    </div>
  </AnimatedHeight>
</template>
