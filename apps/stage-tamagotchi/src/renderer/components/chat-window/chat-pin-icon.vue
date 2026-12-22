<script setup lang="ts">
import { computed, useId } from 'vue'

/**
 * The pin of the floating chat. One pin holds the chat window alone. Two pins hold the chat and the character, because
 * an attached chat shares the pin of the main window. The second pin comes out from behind the first one.
 */
const props = defineProps<{
  /** Whether the chat is attached to the main window. */
  together: boolean
  pressed?: boolean
}>()

const maskId = useId()

/** The head and the needle of `mingcute:pin-2`, so both states match the icons around them. */
const head = 'M12 15c3.547 0 5.696-.35 6.86-.635c.607-.15.795-.824.42-1.324l-.743-.991a10 10 0 0 1-1.9-4.586l-.515-3.605a1 1 0 0 0-.99-.859H8.868a1 1 0 0 0-.99.859l-.515 3.605a10 10 0 0 1-1.9 4.586l-.743.991c-.375.5-.186 1.175.42 1.324C6.304 14.65 8.453 15 12 15Z'
const needle = 'M12 15v7'

const scale = 0.86
/** The stroke keeps its width while the pins shrink. */
const stroke = computed(() => props.together ? 2 / scale : 2)
/** The space that the first pin cuts out of the second one. */
const gap = computed(() => stroke.value + (props.together ? 3 / scale : 3))
const front = computed(() => props.together ? `translate(-3px, 3px) scale(${scale})` : 'none')
const back = computed(() => props.together ? `translate(6px, 0.4px) scale(${scale})` : 'none')
const motionClasses = ['transition-[transform,stroke-width] duration-220 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none']
</script>

<template>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <mask :id="maskId" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <rect width="24" height="24" fill="white" stroke="none" />
      <g :class="motionClasses" :style="{ transform: front, strokeWidth: gap }" fill="black" stroke="black">
        <path :d="head" />
        <path :d="needle" />
      </g>
    </mask>
    <g :mask="`url(#${maskId})`">
      <g :class="motionClasses" :style="{ transform: back, strokeWidth: stroke }">
        <path :d="head" :fill="props.pressed ? 'currentColor' : 'none'" />
        <path :d="needle" />
      </g>
    </g>
    <g :class="motionClasses" :style="{ transform: front, strokeWidth: stroke }">
      <path :d="head" :fill="props.pressed ? 'currentColor' : 'none'" />
      <path :d="needle" />
    </g>
  </svg>
</template>
