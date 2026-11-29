<script setup lang="ts">
import type { ChatMagnet } from '../composables/use-chat-magnet'

import { computed, useId } from 'vue'

import ChatMagnetLock from './chat-magnet-lock.vue'

import { chatColumn, chatLockAt, chatPanelRadius, chatSeamOf, frameLine, frameStrain, mainFramePath, RoundedOutline } from '../../shared/utils/electron/chat-magnet'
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

const lockPlace = computed(() => {
  const state = props.magnet.drawn.value
  if (!state)
    return undefined
  const torn = props.magnet.torn.value
  // A lock that springs open stays where the neck broke, and does not follow the chat.
  const broken = !state.attached && lock.pose.sprung ? torn : undefined
  const seam = broken?.seam ?? chatSeamOf(state.main, state.chat, state.panel)
  const strain = frameStrain(state.attached ? state.tension : broken?.tension ?? 0, props.magnet.motion.link)
  return { at: chatLockAt(state.main, seam, strain), strain }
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
    v-if="path && (props.magnet.motion.opacity > 0 || lock.pose.opacity > 0)"
    aria-hidden="true"
    :class="['pointer-events-none absolute inset-0 size-full']"
  >
    <clipPath :id="clipId">
      <path :d="outsideChat" clip-rule="evenodd" />
    </clipPath>
    <g :clip-path="`url(#${clipId})`">
      <path :d="path" :class="['text-primary/50']" :opacity="props.magnet.motion.opacity" :stroke-width="frameLine" stroke="currentColor" fill="none" />
      <ChatMagnetLock v-if="lockPlace" :lock="lock" :at="lockPlace.at" :strain="lockPlace.strain" />
    </g>
  </svg>
</template>
