<script setup lang="ts">
import type { HTMLAttributes } from 'vue'

import { useIntersectionObserver, usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue'

import { cardMeasureKey } from './card-measure'

/**
 * A value on one line that shrinks from its largest size toward its smallest until it fits. A value that does not fit
 * at the smallest size scrolls in its own box, and each side where text continues fades over one character.
 *
 * The box moves by itself only for a reason: once when it first shows in full, and in a loop while the pointer rests on
 * it or it has the keyboard focus. Then it goes back to the start. A scroll by the hand, for example a sideways swipe, a drag, or
 * an arrow key, hands the box to the hand for good. With reduced motion it never moves by itself.
 */
const props = defineProps<{
  value: string
  unit?: string
  /** The font size in pixels of a value that fits. */
  maxSize: number
  /** The smallest font size in pixels. A longer value scrolls at this size. */
  minSize: number
  /** The classes of the value, without a font size. */
  valueClass?: HTMLAttributes['class']
  /** The classes of the unit, with its own font size. */
  unitClass?: HTMLAttributes['class']
  /** The gap between the value and its unit. */
  gapClass?: HTMLAttributes['class']
}>()

/** The speed of a scroll that moves by itself, in pixels per second. One speed reads evenly at every length. */
const SCROLL_SPEED = 40
/** How long the box rests at each end before it moves on, in milliseconds. */
const SCROLL_HOLD = 1200

const box = useTemplateRef<HTMLElement>('box')
const content = useTemplateRef<HTMLElement>('content')
const size = ref(props.maxSize)
/** How far the value reaches past the box at the smallest size, in pixels. */
const overflow = ref(0)
const edges = ref({ start: false, end: false })
const reducedMotion = usePreferredReducedMotion()

/**
 * The scroll position that the box itself set last. A scroll to another position comes from the hand. A wheel turn that
 * scrolls the page does not move the box, so it does not count.
 */
let ownPosition = 0

function readEdges() {
  const element = box.value
  if (!element)
    return
  edges.value = { start: element.scrollLeft > 1, end: element.scrollLeft < overflow.value - 1 }
}

function scrolled() {
  if (box.value && Math.abs(box.value.scrollLeft - ownPosition) > 1)
    takeByHand()
  readEdges()
}

function measure() {
  const element = box.value
  const inner = content.value
  if (!element || !inner)
    return
  element.style.fontSize = `${props.maxSize}px`
  const room = element.clientWidth
  let next = Math.max(props.minSize, Math.min(props.maxSize, Math.floor(props.maxSize * room / inner.scrollWidth * 2) / 2))
  element.style.fontSize = `${next}px`
  // The gap before the unit does not scale with the font, so the first guess can miss by a pixel or two.
  while (next > props.minSize && inner.scrollWidth > room) {
    next -= 0.5
    element.style.fontSize = `${next}px`
  }
  size.value = next
  overflow.value = Math.max(0, inner.scrollWidth - room)
  // A narrower overflow moves the scroll position back, and that move is not the hand.
  ownPosition = element.scrollLeft
  readEdges()
}
// The first measure runs at mount, so the first frame shows the fitted size.
onMounted(measure)
useResizeObserver(box, measure)
// A layout that changes the width of its cards asks them to measure at once, before a resize reports in the next frame.
const measureRequests = inject(cardMeasureKey, undefined)
if (measureRequests)
  watch(measureRequests, measure, { flush: 'sync' })
watch(() => [props.value, props.unit, props.maxSize, props.minSize], () => nextTick(measure))

const style = computed(() => {
  if (overflow.value <= 0)
    return { fontSize: `${size.value}px` }
  const mask = `linear-gradient(to right, transparent 0, black ${edges.value.start ? '1ch' : '0px'}, black calc(100% - ${edges.value.end ? '1ch' : '0px'}), transparent 100%)`
  return { fontSize: `${size.value}px`, maskImage: mask, WebkitMaskImage: mask }
})

// Each start of a motion takes a new run. A motion stops at its next step when a newer run started.
let run = 0
let byHand = false
/** Whether the pointer rests on the box, and whether the box has the focus. Either one keeps it going. */
const attention = { pointer: false, focus: false }

/** Rests at an end. Returns whether the motion still runs after the rest. */
async function rest(current: number) {
  await new Promise(resolve => setTimeout(resolve, SCROLL_HOLD))
  return current === run
}

/** Moves the box to `to` at the one speed, from where it shows now. */
function slide(to: number, current: number) {
  return new Promise<boolean>((resolve) => {
    const element = box.value
    if (!element)
      return resolve(false)
    const from = element.scrollLeft
    const duration = Math.abs(to - from) / SCROLL_SPEED * 1000
    let start: number | undefined
    const step = (now: number) => {
      if (current !== run)
        return resolve(false)
      start ??= now
      const progress = duration === 0 ? 1 : Math.min(1, (now - start) / duration)
      ownPosition = from + (to - from) * progress
      element.scrollLeft = ownPosition
      if (progress < 1)
        requestAnimationFrame(step)
      else
        resolve(true)
    }
    requestAnimationFrame(step)
  })
}

/** Shows the whole value: to the end and back. While the pointer or the focus stays, it goes again. */
async function play() {
  if (overflow.value <= 0 || byHand || reducedMotion.value === 'reduce')
    return
  const current = ++run
  do {
    if (!await rest(current) || !await slide(overflow.value, current))
      return
    if (!await rest(current) || !await slide(0, current))
      return
  } while (attention.pointer || attention.focus)
}

function attend(kind: keyof typeof attention) {
  const playing = attention.pointer || attention.focus
  attention[kind] = true
  if (!playing)
    void play()
}

/** Without the pointer and the focus, stops and goes back to the start from where it is, at the same speed. */
function leave(kind: keyof typeof attention) {
  attention[kind] = false
  if (attention.pointer || attention.focus || byHand)
    return
  const current = ++run
  if (box.value?.scrollLeft)
    void slide(0, current)
}

// A click also focuses the box, and the pointer plays it already. Only a focus that the browser shows, from the keyboard,
// keeps it going.
function focused(event: FocusEvent) {
  if ((event.currentTarget as HTMLElement).matches(':focus-visible'))
    attend('focus')
}

function takeByHand() {
  byHand = true
  run++
}

// The value plays once when it first shows in full.
const { stop: stopWatchingShow } = useIntersectionObserver(box, ([entry]) => {
  if (!entry?.isIntersecting)
    return
  stopWatchingShow()
  void play()
}, { threshold: 1 })

watch(reducedMotion, (value) => {
  if (value === 'reduce')
    run++
})
onBeforeUnmount(() => run++)
</script>

<template>
  <div
    ref="box"
    :tabindex="overflow > 0 ? 0 : undefined"
    :style="style"
    :class="[
      'min-w-0 overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-md outline-none [scrollbar-width:none]',
      'focus-visible:ring-2 focus-visible:ring-primary-400/60',
    ]"
    @scroll="scrolled"
    @pointerenter="attend('pointer')"
    @pointerleave="leave('pointer')"
    @focus="focused"
    @blur="leave('focus')"
  >
    <span ref="content" :class="['inline-flex items-baseline whitespace-nowrap', props.gapClass]">
      <span :class="props.valueClass">{{ props.value }}</span>
      <span v-if="props.unit" :class="props.unitClass">{{ props.unit }}</span>
    </span>
  </div>
</template>
