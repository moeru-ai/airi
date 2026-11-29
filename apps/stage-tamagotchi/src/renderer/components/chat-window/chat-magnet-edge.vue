<script setup lang="ts">
import type { ChatMagnet } from '../../composables/use-chat-magnet'

import { computed, useId } from 'vue'

import { chatPanelRadius, chatSeamOf, frameLine, RoundedOutline } from '../../../shared/utils/electron/chat-magnet'

/**
 * The part of the chat magnet that the chat draws: the edge of its panel that faces the main window. It grows as the
 * chat comes near, and the line of the main window takes over once the chat is attached.
 */
const props = defineProps<{
  magnet: ChatMagnet
}>()

const gradientId = useId()

const edge = computed(() => {
  const state = props.magnet.drawn.value
  const { opacity, link } = props.magnet.motion
  if (!state || opacity * (1 - link) <= 0)
    return undefined

  const { middle, half } = chatSeamOf(state.main, state.chat, state.panel)
  const inset = frameLine / 2
  const line = new RoundedOutline({
    x: state.panel.x - state.chat.x + inset,
    y: state.panel.y - state.chat.y + inset,
    width: state.panel.width - frameLine,
    height: state.panel.height - frameLine,
  }, chatPanelRadius - inset)
  return {
    path: line.path(),
    x: middle.x - state.chat.x,
    y: middle.y - state.chat.y,
    reach: 24 + half * opacity,
    opacity: opacity * (1 - link),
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
    <radialGradient :id="gradientId" gradientUnits="userSpaceOnUse" :cx="edge.x" :cy="edge.y" :r="edge.reach">
      <stop offset="0" stop-color="currentColor" />
      <stop offset="0.5" stop-color="currentColor" stop-opacity="0.6" />
      <stop offset="1" stop-color="currentColor" stop-opacity="0" />
    </radialGradient>
    <path :d="edge.path" :stroke="`url(#${gradientId})`" :stroke-width="frameLine" fill="none" />
  </svg>
</template>
