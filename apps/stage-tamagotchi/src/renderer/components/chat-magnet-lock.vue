<script setup lang="ts">
import type { Point } from 'electron'

import type { ChatMagnetLock } from '../composables/use-chat-magnet-lock'

import { computed } from 'vue'

import { lockRadius } from '../../shared/utils/electron/chat-magnet'

/**
 * The lock of the chat magnet. It sits inside the main window, in the opening of the frame. Any desktop can be behind it,
 * so it is on an island of its own. A pull strains it: the shackle lifts, and the island stretches toward the chat. A
 * push presses it: the island flattens against the chat, and the shackle sinks into the body.
 */
const props = defineProps<{
  lock: ChatMagnetLock
  /** The middle of the lock, and the direction from it to the chat. */
  at: { point: Point, normal: Point }
  /** How hard the hand pulls the lock, from 0 to 1. */
  pull: number
  /** How hard the hand pushes the lock, from 0 to 1. */
  push: number
}>()

/** The shapes are those of `mingcute:lock-fill`, with a shackle of its own that can move. */
const body = 'M5 8h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Zm6.893 4.005A1.998 1.998 0 0 0 11 15.729V17a1 1 0 1 0 2 0v-1.27a1.997 1.997 0 0 0-.894-3.725Z'
const shackle = 'M7 11V8a5 5 0 0 1 10 0v3'
/** The sparks fly from the gap that the shackle leaves in the body. Each has a direction in degrees. */
const sparks = [-62, -18, 26]
const scale = 0.58

const placed = computed(() => {
  const { x, y } = props.at.normal
  const along = 1 + 0.08 * props.pull - 0.14 * props.push
  const across = 1 - 0.06 * props.pull + 0.1 * props.push
  const skew = x * y * (along - across)
  const matrix = [x * x * along + y * y * across, skew, skew, y * y * along + x * x * across]
  return `translate(${props.at.point.x} ${props.at.point.y}) matrix(${matrix.join(' ')} 0 0)`
})

const shackleMotion = computed(() => {
  const { open } = props.lock.pose
  const lift = 1.2 * open + (1.6 * props.pull - 1 * props.push) * (1 - open)
  return `translate(0 ${-lift}) rotate(${-26 * open} 7 9)`
})

/** The snap presses the body onto its lower edge. */
const bodyMotion = computed(() => {
  const { press } = props.lock.pose
  return `translate(12 22) scale(${1 + 0.1 * press} ${1 - 0.16 * press}) translate(-12 -22)`
})

const sparkMotion = computed(() => {
  const { burst } = props.lock.pose
  return { from: 1.5 + 3 * burst, to: 1.5 + 5 * Math.min(burst * 1.6, 1), opacity: 1 - burst }
})
</script>

<template>
  <g :transform="placed" :opacity="props.lock.pose.opacity" :class="['text-neutral-700 dark:text-neutral-100', 'drop-shadow-[0_1px_2px_rgba(0,0,0,0.2)]']">
    <circle :r="lockRadius * (1 - 0.06 * props.lock.pose.press)" :class="['fill-neutral-50/90 dark:fill-neutral-800/90']" />
    <g :transform="`scale(${scale}) translate(-12 -12.5)`">
      <g :transform="bodyMotion">
        <path :d="shackle" :transform="shackleMotion" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" fill="none" />
        <path :d="body" fill="currentColor" fill-rule="evenodd" />
      </g>
      <path
        v-for="angle in sparks"
        :key="angle"
        :d="`M${sparkMotion.from} 0H${sparkMotion.to}`"
        :transform="`translate(17.5 7) rotate(${angle})`"
        :opacity="sparkMotion.opacity"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
      />
    </g>
  </g>
</template>
