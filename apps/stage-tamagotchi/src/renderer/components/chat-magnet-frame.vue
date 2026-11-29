<script setup lang="ts">
import type { ChatMagnet } from '../composables/use-chat-magnet'

import { computed, useId } from 'vue'

import { chatColumn, chatPanelRadius, chatSeamOf, frameLine, mainFramePath, RoundedOutline } from '../../shared/utils/electron/chat-magnet'

/**
 * The part of the chat magnet that the main window draws: its resize border as one line, which runs into the edge of an
 * attached chat, peels off it when the hand pulls, and closes again after a tear. It stays inside the window.
 */
const props = defineProps<{
  magnet: ChatMagnet
}>()

const clipId = useId()

const path = computed(() => {
  const state = props.magnet.drawn.value
  if (!state)
    return undefined
  const { link } = props.magnet.motion
  const torn = props.magnet.torn.value
  if (!state.attached)
    return mainFramePath(state.main, torn?.seam ?? chatSeamOf(state.main, state.chat, state.panel), { attached: false, tension: torn?.tension ?? 0, link: torn ? link : 0 })
  return mainFramePath(state.main, chatSeamOf(state.main, state.chat, state.panel), { attached: true, tension: state.tension, link })
})

/** The window without the surfaces of the chat, which covers the line. The order of the two windows does not matter then. */
const outsideChat = computed(() => {
  const state = props.magnet.drawn.value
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
    v-if="path && props.magnet.motion.opacity > 0"
    aria-hidden="true"
    :class="['pointer-events-none absolute inset-0 size-full', 'text-primary/50']"
    :style="{ opacity: props.magnet.motion.opacity }"
  >
    <clipPath :id="clipId">
      <path :d="outsideChat" clip-rule="evenodd" />
    </clipPath>
    <path :d="path" :clip-path="`url(#${clipId})`" :stroke-width="frameLine" stroke="currentColor" fill="none" />
  </svg>
</template>
