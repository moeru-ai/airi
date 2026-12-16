<script setup lang="ts">
import { useElementSize } from '@vueuse/core'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'

const props = withDefaults(defineProps<{
  /** `true` when the composer slot owns its bottom space, such as a foldable composer whose tab drops to the bottom edge. */
  composerAtEdge?: boolean
  /** Space in pixels that floating controls cover at the top. The composer and the scrollbar end below it. */
  headInset?: number
}>(), {
  composerAtEdge: false,
  headInset: 0,
})

defineSlots<{
  composer: () => unknown
  history: (props: { tailInset: number }) => unknown
}>()

const historyLayer = useTemplateRef<HTMLElement>('history-layer')
const composerLayer = useTemplateRef<HTMLElement>('composer-layer')
const flightLayer = useTemplateRef<HTMLElement>('flight-layer')
const { height: composerHeight } = useElementSize(composerLayer, undefined, { box: 'border-box' })
const layoutStyle = computed(() => ({
  '--chat-composer-height': `${composerHeight.value}px`,
  '--chat-head-inset': `${props.headInset}px`,
}))
/** The space under the composer layer. Only `composerAtEdge` changes it. */
const composerMarginBottom = shallowRef(0)
watch([composerLayer, () => props.composerAtEdge], ([layer]) => {
  composerMarginBottom.value = layer ? Number.parseFloat(getComputedStyle(layer).marginBottom) : 0
}, { flush: 'post', immediate: true })

defineExpose({
  historyLayer,
  composerLayer,
  flightLayer,
  /** How far up from the bottom of the history the composer layer covers it: its height and the space under it. */
  composerCover: computed(() => composerHeight.value + composerMarginBottom.value),
})
</script>

<template>
  <div
    data-testid="chat-viewport-layout"
    :class="[
      'chat-viewport-layout',
      props.headInset > 0 ? 'chat-viewport-layout--under-controls' : '',
    ]"
    :style="layoutStyle"
  >
    <div
      ref="history-layer"
      data-testid="chat-history-layer"
      :class="[
        'chat-history-layer',
      ]"
    >
      <slot name="history" :tail-inset="composerHeight" />
    </div>

    <div
      ref="composer-layer"
      data-testid="chat-composer-layer"
      :class="[
        'chat-composer-layer',
        composerAtEdge ? 'chat-composer-layer--at-edge' : '',
      ]"
    >
      <slot name="composer" />
    </div>

    <!-- A sent text flies from the composer into the history on this layer, above the composer. -->
    <div ref="flight-layer" data-testid="chat-flight-layer" :class="['chat-flight-layer']" aria-hidden="true" />
  </div>
</template>

<style scoped>
.chat-viewport-layout {
  display: grid;
  grid-template-areas: 'chat-stack';
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.chat-history-layer {
  grid-area: chat-stack;
  position: relative;
  min-height: 0;
}

.chat-composer-layer,
.chat-flight-layer {
  position: relative;
  z-index: 20;
}

.chat-composer-layer {
  grid-area: chat-stack;
  align-self: end;
  min-height: 0;
  max-height: calc(100% - 1rem - var(--chat-head-inset));
  margin: 0 1rem 1rem;
  overflow: hidden;
}

.chat-flight-layer {
  grid-area: chat-stack;
  pointer-events: none;
}

.chat-composer-layer--at-edge {
  margin-bottom: 0;
}

.chat-viewport-layout :deep(.chat-history-list) {
  /* Where the first message rests and where the newest message ends: past the controls and the composer, and the padding. */
  --chat-history-top-inset: calc(var(--chat-head-inset) + 1rem);
  --chat-history-bottom-inset: calc(var(--chat-composer-height) + 1rem);

  box-sizing: border-box;
  border-radius: 0 !important;
  padding: 1rem;
}

.chat-viewport-layout :deep(.chat-history-scroll-area > .scrollable-area-scrollbar--vertical) {
  margin-top: var(--chat-head-inset);
}

/*
 * The messages pass under the controls at the top, and under the composer. They fade toward both edges of the area, which
 * would cut them. The fade at the bottom is shorter than the space under the newest message.
 */
.chat-viewport-layout--under-controls :deep(.chat-history-list) {
  mask-image: linear-gradient(
    to bottom,
    transparent,
    black var(--chat-head-inset),
    black calc(100% - 2rem),
    transparent
  );
}

.chat-viewport-layout :deep(.chat-history-list)::after {
  display: block;
  height: var(--chat-history-bottom-inset);
  content: '';
  pointer-events: none;
}
</style>
