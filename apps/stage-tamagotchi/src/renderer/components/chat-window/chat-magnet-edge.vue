<script setup lang="ts">
import type { Rectangle } from 'electron'

import type { ChatMagnet } from '../../composables/use-chat-magnet'

import { computed, useId } from 'vue'

import { chatColumn, chatPanelRadius, chatSeamOf, frameLine, mainFrameRadius, RoundedOutline } from '../../../shared/utils/electron/chat-magnet'

/**
 * The part of the chat magnet that the chat draws: the edge of its panel that faces the main window. It grows as the
 * chat comes near, and the line of the main window takes over once the chat is attached.
 *
 * A chat that lies across the edge of the main window covers a part of its line. The chat then draws its own outline
 * inside the main window instead, so the line of the main window runs around the chat.
 */
const props = defineProps<{
  magnet: ChatMagnet
}>()

const gradientId = useId()
const insideId = useId()

/** Whether `rect` lies across the edge of `main`, partly inside and partly outside it. */
function crosses(rect: Rectangle, main: Rectangle) {
  const overlaps = rect.x < main.x + main.width && rect.x + rect.width > main.x && rect.y < main.y + main.height && rect.y + rect.height > main.y
  const inside = rect.x >= main.x && rect.x + rect.width <= main.x + main.width && rect.y >= main.y && rect.y + rect.height <= main.y + main.height
  return overlaps && !inside
}

const edge = computed(() => {
  const state = props.magnet.drawn.value
  const { opacity, link } = props.magnet.motion
  if (!state || opacity * (1 - link) <= 0)
    return undefined

  // The line runs inside the edge of a surface, in the coordinates of the chat window.
  const inset = frameLine / 2
  const lineOf = (rect: Rectangle, radius: number) => new RoundedOutline({
    x: rect.x - state.chat.x + inset,
    y: rect.y - state.chat.y + inset,
    width: rect.width - frameLine,
    height: rect.height - frameLine,
  }, radius - inset).path()

  const main = { x: 0, y: 0, ...state.main }
  const covering = [
    { rect: state.panel, radius: chatPanelRadius },
    ...state.column ? [{ rect: state.column, radius: chatColumn.radius }] : [],
  ].filter(({ rect }) => crosses(rect, main))
  if (covering.length) {
    return {
      opacity: opacity * (1 - link),
      inside: {
        main: new RoundedOutline({ ...main, x: -state.chat.x, y: -state.chat.y }, mainFrameRadius).path(),
        paths: covering.map(({ rect, radius }) => lineOf(rect, radius)),
      },
    }
  }

  const { middle, half } = chatSeamOf(state.main, state.chat, state.panel)
  return {
    opacity: opacity * (1 - link),
    near: {
      path: lineOf(state.panel, chatPanelRadius),
      x: middle.x - state.chat.x,
      y: middle.y - state.chat.y,
      reach: 24 + half * opacity,
    },
  }
})
</script>

<template>
  <svg
    v-if="edge"
    aria-hidden="true"
    :class="['pointer-events-none absolute inset-0 z-999 size-full', 'text-primary/50']"
    :style="{ opacity: edge.opacity }"
  >
    <template v-if="edge.inside">
      <clipPath :id="insideId">
        <path :d="edge.inside.main" />
      </clipPath>
      <path v-for="path in edge.inside.paths" :key="path" :d="path" :clip-path="`url(#${insideId})`" :stroke-width="frameLine" stroke="currentColor" fill="none" />
    </template>
    <template v-else-if="edge.near">
      <radialGradient :id="gradientId" gradientUnits="userSpaceOnUse" :cx="edge.near.x" :cy="edge.near.y" :r="edge.near.reach">
        <stop offset="0" stop-color="currentColor" />
        <stop offset="0.5" stop-color="currentColor" stop-opacity="0.6" />
        <stop offset="1" stop-color="currentColor" stop-opacity="0" />
      </radialGradient>
      <path :d="edge.near.path" :stroke="`url(#${gradientId})`" :stroke-width="frameLine" fill="none" />
    </template>
  </svg>
</template>
