<script setup lang="ts">
import { AnimatedHeight } from '@proj-airi/ui'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

import { cardHeadClasses, cardIconSquareClasses, cardSurfaceClasses, cardTitleClasses, cardTrayClasses, cardWatermarkClasses } from '../../../../libs/cards/classes'

/**
 * The card that a notice unfolds into: the head names what the notice is about, the body shows it, and the tray says how
 * it ended. The full report stays folded in the tray. It is the panel of its pill, so it draws the only border.
 */
const props = defineProps<{
  /** An icon class, such as `i-tabler:terminal-2`. */
  icon: string
  title: string
  subtitle?: string
  /** How the notice ended. A notice that does not say leaves it out. */
  outcome?: { icon: string, text: string }
}>()

defineSlots<{
  default: (props: Record<string, never>) => unknown
  /** The full report, for example the text that the model read. */
  report: (props: Record<string, never>) => unknown
}>()

const { t } = useI18n()
const reportOpen = ref(false)
</script>

<template>
  <section :class="cardSurfaceClasses">
    <div :class="cardHeadClasses">
      <span :class="[props.icon, cardWatermarkClasses]" aria-hidden="true" />
      <div :class="['relative flex items-center gap-2']">
        <span :class="cardIconSquareClasses">
          <span :class="[props.icon, 'text-base']" aria-hidden="true" />
        </span>
        <span :class="['min-w-0 flex flex-col']">
          <span :class="cardTitleClasses">{{ props.title }}</span>
          <span v-if="props.subtitle" :class="['truncate text-[11px]', 'text-neutral-500 dark:text-neutral-400']">{{ props.subtitle }}</span>
        </span>
      </div>
    </div>

    <div :class="['flex flex-col gap-2 px-2.5 py-2.5']">
      <slot />
    </div>

    <!-- The report unfolds under the tray line. Only the bottom edge of the tray moves. -->
    <AnimatedHeight>
      <div :class="cardTrayClasses">
        <div :class="['flex items-center justify-between gap-2']">
          <span v-if="props.outcome" :class="['min-w-0 flex items-center gap-1 text-[11px] font-medium', 'text-neutral-600 dark:text-neutral-300']">
            <span aria-hidden="true" :class="[props.outcome.icon, 'shrink-0 text-xs text-primary-500 dark:text-primary-400']" />
            {{ props.outcome.text }}
          </span>
          <button
            type="button"
            :aria-expanded="reportOpen"
            :class="[
              'ms-auto shrink-0 flex items-center gap-1 rounded-lg px-1 py-0.5 text-[11px] outline-none',
              'text-primary-600 transition-colors duration-150 hover:text-primary-700',
              'dark:text-primary-300 dark:hover:text-primary-200',
              'focus-visible:ring-2 focus-visible:ring-primary-400/60',
            ]"
            @click="reportOpen = !reportOpen"
          >
            <span aria-hidden="true" :class="[reportOpen ? 'i-tabler:chevron-up' : 'i-tabler:chevron-down', 'text-xs']" />
            {{ t('stage.chat.notice.report') }}
          </button>
        </div>
        <div v-if="reportOpen" :class="['flex flex-col gap-1.5 pt-2']">
          <slot name="report" />
        </div>
      </div>
    </AnimatedHeight>
  </section>
</template>
