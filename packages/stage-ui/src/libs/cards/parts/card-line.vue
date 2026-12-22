<script setup lang="ts">
import { computed, useId } from 'vue'

/**
 * A line of values in order, with a fill under it. The axis shows the first and the last label, and the last value
 * stands above the line.
 */
const props = defineProps<{
  points: { label: string, value: number }[]
  unit?: string
}>()

/** An SVG id is global to the page, so each line names its own fill. */
const fill = `card-line-fill-${useId()}`

const low = computed(() => Math.min(...props.points.map(point => point.value)))
const high = computed(() => Math.max(...props.points.map(point => point.value)))
/** The places of the points, in percent of the chart box. A flat line sits in the middle. */
const places = computed(() => props.points.map((point, index) => ({
  x: props.points.length > 1 ? index / (props.points.length - 1) * 100 : 50,
  y: high.value > low.value ? 92 - (point.value - low.value) / (high.value - low.value) * 84 : 50,
})))
const path = computed(() => places.value.map((place, index) => `${index === 0 ? 'M' : 'L'}${place.x},${place.y}`).join(' '))
const last = computed(() => places.value.at(-1))
const lastPoint = computed(() => props.points.at(-1))

function valueText(value: number) {
  return props.unit ? `${value} ${props.unit}` : String(value)
}
</script>

<template>
  <div :class="['flex flex-col gap-1 px-1 text-[10px]', 'text-neutral-500 dark:text-neutral-400']">
    <span v-if="lastPoint" :class="['self-end text-[11px] font-medium tabular-nums', 'text-primary-600 dark:text-primary-300']">
      {{ lastPoint.label }} · {{ valueText(lastPoint.value) }}
    </span>
    <div :class="['flex items-stretch gap-2']">
      <span v-if="points.length" :class="['flex flex-col justify-between tabular-nums']">
        <span>{{ valueText(high) }}</span>
        <span>{{ valueText(low) }}</span>
      </span>
      <div :class="['relative h-20 min-w-0 flex-1', 'text-primary-500 dark:text-primary-400']">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" :class="['absolute inset-0 size-full overflow-visible']">
          <defs>
            <linearGradient :id="fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="currentColor" stop-opacity="0.3" />
              <stop offset="100%" stop-color="currentColor" stop-opacity="0" />
            </linearGradient>
          </defs>
          <path v-if="places.length > 1" :d="`${path} L100,100 L0,100 Z`" :fill="`url(#${fill})`" />
          <path :d="path" fill="none" stroke="currentColor" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" />
        </svg>
        <!-- The dot is HTML, so the stretched chart does not stretch it. -->
        <span
          v-if="last"
          aria-hidden="true"
          :class="['absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2', 'bg-primary-500 ring-white dark:bg-primary-400 dark:ring-neutral-900']"
          :style="{ left: `${last.x}%`, top: `${last.y}%` }"
        />
      </div>
    </div>
    <span v-if="points.length" :class="['flex justify-between']">
      <span>{{ points[0]!.label }}</span>
      <span>{{ points.at(-1)!.label }}</span>
    </span>
  </div>
</template>
