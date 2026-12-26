<script setup lang="ts">
import { useTemplateRef } from 'vue'

import { useScrollEdgeFade } from '../../../../composables/use-scroll-edge-fade'

/**
 * A part of an unfolded tool call that can grow long, such as a payload or a description.
 * It scrolls inside a fixed height, and its content fades out at each edge where it goes on.
 */

const scroller = useTemplateRef<HTMLElement>('scroller')
// The box resizes when the window rewraps the text. Inside the fixed height, only a content change shows that a streamed
// result grew, and the fades measure on both.
const fadeStyle = useScrollEdgeFade(scroller)
</script>

<template>
  <div
    ref="scroller"
    :class="[
      'flex flex-col max-h-72 overflow-auto',
      'mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]',
    ]"
    :style="fadeStyle"
  >
    <slot />
  </div>
</template>
