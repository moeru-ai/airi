<script setup lang="ts">
import type { Point, Rectangle } from 'electron'

import type { PlaceAround } from '../../shared/utils/electron/chat-magnet'
import type { ChatMagnet } from '../composables/use-chat-magnet'

import { usePreferredReducedMotion, useRafFn } from '@vueuse/core'
import { clamp } from 'es-toolkit'
import { computed, reactive, useId, watch } from 'vue'

import ChatMagnetLock from './chat-magnet-lock.vue'

import { aroundOutline, chatColumn, chatLockAt, chatPanelRadius, chatPushTravel, chatSeamOf, frameLine, frameStrain, giveOf, lockRadius, mainFramePath, placeAround, RoundedOutline } from '../../shared/utils/electron/chat-magnet'
import { useChatMagnetLock } from '../composables/use-chat-magnet-lock'

/**
 * The part of the chat magnet that the main window draws: its resize border as one line, which runs into the edge of an
 * attached chat, peels off it when the hand pulls, and closes again after a tear. The lock between the two windows is in
 * its opening. Both stay inside the window.
 */
const props = defineProps<{
  magnet: ChatMagnet
}>()

const clipId = useId()
const lock = useChatMagnetLock(props.magnet)

/** How hard the hand pulls and pushes. The spring of a release takes them a little past 0. */
const strain = computed(() => ({
  tension: Math.max(props.magnet.motion.tension, 0),
  pressure: Math.max(props.magnet.motion.pressure, 0),
}))

/**
 * Where the two windows are. A chat that a push moved goes back with the frame after the hand let go, before the main
 * process says where it rests.
 */
const geometry = computed(() => {
  const state = props.magnet.drawn.value
  if (!state)
    return undefined
  const back = giveOf(strain.value.pressure) - giveOf(state.pressure)
  if (!state.attached || Math.abs(back) < 0.01)
    return state
  const { normal } = chatSeamOf(state.main, state.chat, state.panel)
  const moved = <T extends Rectangle | undefined>(rect: T): T => rect && { ...rect, x: rect.x + normal.x * back, y: rect.y + normal.y * back }
  return { ...state, chat: moved(state.chat), panel: moved(state.panel), column: moved(state.column) }
})

const path = computed(() => {
  const state = geometry.value
  if (!state)
    return undefined
  const { link } = props.magnet.motion
  const { tension, pressure } = strain.value
  const torn = props.magnet.torn.value
  if (!state.attached)
    return mainFramePath(state.main, torn?.seam ?? chatSeamOf(state.main, state.chat, state.panel), { attached: false, tension: torn?.tension ?? 0, link: torn ? link : 0 })
  return mainFramePath(state.main, chatSeamOf(state.main, state.chat, state.panel), { attached: true, tension, pressure, link })
})

/** How fast the lock follows its place, as a soft spring, in radians per millisecond. */
const FOLLOW_RATE = 0.05
/** How much the follow damps, from 0 to 1. Below 1, the lock comes to rest with a small give. */
const FOLLOW_DAMPING = 0.75
/** How far the edge of the chat can come nearer to the lock than at rest. It is less than the gap beside the lock. */
const FOLLOW_SLACK = 6
/** The speed in pixels per millisecond at which the lock is the longest. */
const FOLLOW_FAST = 1.5

/** The tear of a push, and how far the chat went past it. `undefined` without one. */
const pushThrough = computed(() => {
  const state = geometry.value
  const torn = props.magnet.torn.value
  if (!state || state.attached || !torn?.inward || !lock.pose.sprung)
    return undefined
  return { torn, travel: chatPushTravel(torn.seam, state.panel) }
})

/**
 * How far the chat went past the tear of a push, as the lock feels it. The lock stands ahead of the chat and follows its
 * edge as a soft spring: it falls a little behind when the chat starts, and comes to rest after the chat stops. It never
 * leaves the edge and is never thrown.
 */
const slide = reactive({ value: 0, speed: 0 })
const reducedMotion = usePreferredReducedMotion()

/** One frame of the soft spring that the lock follows its place with. Small steps keep it stable when a frame is long. */
function follow(spring: { value: number, speed: number }, target: number, delta: number) {
  for (let rest = Math.min(delta, 64); rest > 0; rest -= 8) {
    const time = Math.min(rest, 8)
    spring.speed += (FOLLOW_RATE ** 2 * (target - spring.value) - 2 * FOLLOW_DAMPING * FOLLOW_RATE * spring.speed) * time
    spring.value += spring.speed * time
  }
}

const { pause: stopSliding, resume: startSliding } = useRafFn(({ delta }) => {
  const pushed = pushThrough.value
  if (!pushed) {
    stopSliding()
    return
  }
  const edge = pushed.travel
  if (reducedMotion.value === 'reduce') {
    Object.assign(slide, { value: edge, speed: 0 })
    return
  }
  follow(slide, edge, delta)
  if (slide.value < edge - FOLLOW_SLACK)
    Object.assign(slide, { value: edge - FOLLOW_SLACK, speed: Math.max(slide.speed, 0) })
}, { immediate: false })
/** The place of the lock. The chat can move after the last frame of the spring, and it still never covers the lock. */
const pushedDistance = computed(() => Math.max(slide.value, (pushThrough.value?.travel ?? 0) - FOLLOW_SLACK))
// The lock starts where it was at the tear, also when the chat went some way already, and follows from there.
watch(() => pushThrough.value, (pushed, before) => {
  if (!pushed || before)
    return
  Object.assign(slide, { value: 0, speed: 0 })
  startSliding()
})

const lockPlace = computed(() => {
  const state = geometry.value
  if (!state)
    return undefined
  const { link } = props.magnet.motion
  const { tension, pressure } = strain.value
  const torn = props.magnet.torn.value
  // A lock that springs open stays where the neck broke. A chat that a push tore off pushes it ahead.
  const broken = !state.attached && lock.pose.sprung ? torn : undefined
  if (broken?.inward) {
    // A fast lock stretches along its way.
    const at = chatLockAt(state.main, broken.seam, frameStrain(broken.tension, 1), pushedDistance.value)
    return { at, pull: Math.min(Math.abs(slide.speed) / FOLLOW_FAST, 1), push: 0 }
  }
  const seam = broken?.seam ?? chatSeamOf(state.main, state.chat, state.panel)
  const pull = state.attached ? frameStrain(tension, link) : frameStrain(broken?.tension ?? 0, link)
  const push = state.attached ? frameStrain(pressure, link) : 0
  return { at: chatLockAt(state.main, seam, Math.max(pull, push)), pull, push }
})

/** The sign of a value that the normals of the outlines give, without their rounding errors. */
const signOf = (value: number) => Math.abs(value) < 1e-6 ? 0 : Math.sign(value)

/** The edge of the main window that the lock faces, from the signs of its normal. A corner has two. */
function facingOf(normal: Point) {
  return `${signOf(normal.x)} ${signOf(normal.y)}`
}

/**
 * A chat that comes to face the next edge of the main window takes the lock there around the corner of its panel. The
 * lock follows its new place as a soft spring from where it shows, and its way moves with the chat. `value` goes from
 * 0 to 1. A chat that goes to the opposite edge glides across the main window, and its lock goes there at once.
 */
const around = reactive<{ from?: PlaceAround, value: number, speed: number }>({ value: 1, speed: 0 })
const { pause: stopGoingAround, resume: startGoingAround } = useRafFn(({ delta }) => {
  follow(around, 1, delta)
  if (Math.abs(1 - around.value) < 1e-3 && Math.abs(around.speed) < 1e-4) {
    Object.assign(around, { from: undefined, value: 1, speed: 0 })
    stopGoingAround()
  }
}, { immediate: false })

function shownLockOf(place: typeof lockPlace.value, state: typeof geometry.value) {
  if (!place || !state || !around.from)
    return place
  const outline = new RoundedOutline(state.panel, chatPanelRadius)
  const { point, normal } = aroundOutline(outline, around.from, placeAround(outline, place.at.point), around.value)
  // The corner of the panel can be near the edge of the main window. The lock keeps inside it on the way.
  const inside = { x: clamp(point.x, lockRadius, state.main.width - lockRadius), y: clamp(point.y, lockRadius, state.main.height - lockRadius) }
  return { ...place, at: { point: inside, normal: { x: -normal.x, y: -normal.y } } }
}

watch(lockPlace, (place, before) => {
  const state = geometry.value
  if (!place || !before || !state || facingOf(place.at.normal) === facingOf(before.at.normal))
    return
  // A lock that does not show has no way to go. It shows again where its chat is.
  const opposite = signOf(place.at.normal.x * before.at.normal.x + place.at.normal.y * before.at.normal.y) < 0
  if (opposite || lock.pose.opacity <= 0 || reducedMotion.value === 'reduce') {
    Object.assign(around, { from: undefined, value: 1, speed: 0 })
    stopGoingAround()
    return
  }
  const shown = shownLockOf(before, state)!
  Object.assign(around, { from: placeAround(new RoundedOutline(state.panel, chatPanelRadius), shown.at.point), value: 0, speed: 0 })
  startGoingAround()
}, { flush: 'sync' })

const shownLock = computed(() => shownLockOf(lockPlace.value, geometry.value))

/** The window without the surfaces of the chat, which covers the line. The order of the two windows does not matter then. */
const outsideChat = computed(() => {
  const state = geometry.value
  if (!state)
    return undefined
  return [
    `M0 0H${state.main.width}V${state.main.height}H0Z`,
    new RoundedOutline(state.panel, chatPanelRadius).path(),
    state.column ? new RoundedOutline(state.column, chatColumn.radius).path() : '',
  ].join('')
})
</script>

<template>
  <svg
    v-if="path && (props.magnet.motion.opacity > 0 || lock.pose.opacity > 0)"
    aria-hidden="true"
    :class="['pointer-events-none absolute inset-0 size-full']"
  >
    <clipPath :id="clipId">
      <path :d="outsideChat" clip-rule="evenodd" />
    </clipPath>
    <g :clip-path="`url(#${clipId})`">
      <path :d="path" :class="['text-primary/50']" :opacity="props.magnet.motion.opacity" :stroke-width="frameLine" stroke="currentColor" fill="none" />
      <ChatMagnetLock v-if="shownLock" :lock="lock" :at="shownLock.at" :pull="shownLock.pull" :push="shownLock.push" />
    </g>
  </svg>
</template>
