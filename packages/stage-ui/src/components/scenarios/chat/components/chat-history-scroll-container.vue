<script setup lang="ts">
import { ScrollableArea } from '@proj-airi/ui'
import { computed, useTemplateRef } from 'vue'

defineOptions({
  inheritAttrs: false,
})

const props = withDefaults(defineProps<{
  variant: 'desktop' | 'mobile'
  /** When the desktop scrollbar shows: while scrolling, or also while the pointer is over the history. */
  scrollbar?: 'scroll' | 'hover'
  /** Space in pixels between the desktop scrollbar and the edge it sits on. The content keeps the full width. */
  scrollbarInset?: number
}>(), {
  scrollbar: 'scroll',
  scrollbarInset: 0,
})

const desktopAreaRef = useTemplateRef<InstanceType<typeof ScrollableArea>>('desktop-area')
const mobileViewportRef = useTemplateRef<HTMLElement>('mobile-viewport')
const viewport = computed<HTMLElement | null>(() => props.variant === 'desktop'
  ? desktopAreaRef.value?.viewport ?? null
  : mobileViewportRef.value)
/** The element that holds the viewport and its scrollbar. The mobile viewport is its own, with the native scrollbar. */
const area = computed<HTMLElement | null>(() => props.variant === 'desktop'
  ? (desktopAreaRef.value?.$el as HTMLElement | undefined) ?? null
  : mobileViewportRef.value)

defineExpose({
  viewport,
  area,
})
</script>

<template>
  <ScrollableArea
    v-if="props.variant === 'desktop'"
    ref="desktop-area"
    v-bind="$attrs"
    :type="props.scrollbar"
    :style="props.scrollbarInset ? { '--chat-history-scrollbar-inset': `${props.scrollbarInset}px` } : undefined"
    :viewport-class="[
      'chat-history-list',
    ]"
    :class="[
      'chat-history-scroll-area h-full w-full',
    ]"
  >
    <slot />
  </ScrollableArea>

  <div
    v-else
    ref="mobile-viewport"
    v-bind="$attrs"
    :class="[
      'chat-history-list chat-history-list--mobile',
      'relative h-full w-full overflow-y-auto rounded-xl',
      '<sm:px-2 <sm:py-2',
    ]"
  >
    <slot />
  </div>
</template>

<style scoped>
.chat-history-scroll-area {
  width: 100%;
  height: 100%;
}

.chat-history-scroll-area :deep(.chat-history-list) {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: 0.75rem;
}

.chat-history-scroll-area :deep(.scrollable-area-scrollbar--vertical) {
  margin-inline-end: var(--chat-history-scrollbar-inset, 0px);
  will-change: opacity;
}

.chat-history-scroll-area :deep(.scrollable-area-scrollbar--vertical[data-state='visible']) {
  animation: chat-history-scrollbar-fade-in 150ms ease-out both;
}

.chat-history-scroll-area :deep(.scrollable-area-scrollbar--vertical[data-state='hidden']) {
  animation: chat-history-scrollbar-fade-out 180ms ease-in both;
}

@keyframes chat-history-scrollbar-fade-in {
  from {
    opacity: 0;
  }

  to {
    opacity: 1;
  }
}

@keyframes chat-history-scrollbar-fade-out {
  from {
    opacity: 1;
  }

  to {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .chat-history-scroll-area :deep(.scrollable-area-scrollbar--vertical) {
    animation-duration: 1ms;
  }
}

.chat-history-list--mobile {
  position: relative;
  width: 100%;
  height: 100%;
  overflow-y: auto;
  border-radius: 0.75rem;
}

.chat-history-list--mobile :deep(.chat-message-item-container) {
  --chat-top-fade-transparent-stop: -1px;
  --chat-top-fade-opaque-stop: 0px;

  -webkit-mask-image: linear-gradient(
    to bottom,
    transparent var(--chat-top-fade-transparent-stop),
    black var(--chat-top-fade-opaque-stop)
  );
  mask-image: linear-gradient(
    to bottom,
    transparent var(--chat-top-fade-transparent-stop),
    black var(--chat-top-fade-opaque-stop)
  );
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
}
</style>
