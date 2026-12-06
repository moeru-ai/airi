<script setup lang="ts">
import type { MorphIslandProps } from './types'

import { onClickOutside, useElementSize, useEventListener, usePreferredReducedMotion } from '@vueuse/core'
import { computed, ref, useTemplateRef, watch } from 'vue'

import { springEasing } from '../../animations/spring'

/**
 * Dynamic Island-style floating container that morphs a single unified pill into
 * a single unified card using a fixed-width outer slot and Sileo-style CSS spring
 * transitions (`contain: layout style`, `content-visibility: hidden` when collapsed,
 * zero parent centering drift, and asymmetric open/close damped springs).
 */
const props = withDefaults(defineProps<MorphIslandProps>(), {
  expanded: false,
  variant: 'glass',
  radius: 20,
  collapseOnOutsideClick: true,
  collapseOnEscape: true,
})

const emit = defineEmits<{
  (e: 'update:expanded', value: boolean): void
  (e: 'collapse'): void
}>()

const PILL_HEIGHT = 40
const MAX_WIDTH = 350
const TRIGGER_HORIZONTAL_PADDING = 28

const GLASS_OPEN_SPRING = springEasing(0.18, 340)
const LIQUID_OPEN_SPRING = springEasing(0.24, 380)
const CLOSE_SPRING = springEasing(0, 240)

const reducedMotion = usePreferredReducedMotion()
const slotRef = useTemplateRef<HTMLElement>('slotRef')
const surfaceRef = useTemplateRef<HTMLElement>('surfaceRef')
const triggerInnerRef = useTemplateRef<HTMLElement>('triggerInnerRef')
const bodyMeasureRef = useTemplateRef<HTMLElement>('bodyMeasureRef')

const { width: slotWidth } = useElementSize(slotRef, undefined, { box: 'border-box' })
const { width: measuredTriggerWidth } = useElementSize(triggerInnerRef, undefined, { box: 'border-box' })
const { height: measuredBodyHeight } = useElementSize(bodyMeasureRef, undefined, { box: 'border-box' })

const cachedPillWidth = ref(0)
const ready = ref(false)

// Measure the single rendered trigger slot while collapsed so stateful trigger content
// is never mounted twice.
watch([measuredTriggerWidth, () => props.expanded], ([w, expanded]) => {
  if (!expanded && w > 0) {
    cachedPillWidth.value = Math.ceil(w + TRIGGER_HORIZONTAL_PADDING)
    if (!ready.value) {
      requestAnimationFrame(() => {
        ready.value = true
      })
    }
  }
  else if (expanded && !ready.value && slotWidth.value > 0) {
    requestAnimationFrame(() => {
      ready.value = true
    })
  }
}, { immediate: true })

const outerWidth = computed(() => Math.min(MAX_WIDTH, Math.max(240, Math.ceil(slotWidth.value || MAX_WIDTH))))
const pillWidth = computed(() => {
  const w = cachedPillWidth.value || Math.ceil(measuredTriggerWidth.value + TRIGGER_HORIZONTAL_PADDING)
  return Math.min(outerWidth.value, Math.max(PILL_HEIGHT, w || 156))
})
const bodyHeight = computed(() => Math.max(72, Math.ceil(measuredBodyHeight.value)))

const currentWidth = computed(() => props.expanded ? outerWidth.value : pillWidth.value)
const currentHeight = computed(() => props.expanded ? PILL_HEIGHT + bodyHeight.value : PILL_HEIGHT)
const currentX = computed(() => Math.max(0, (outerWidth.value - currentWidth.value) / 2))
const openSpring = computed(() => props.variant === 'liquid' ? LIQUID_OPEN_SPRING : GLASS_OPEN_SPRING)

const cssVars = computed(() => ({
  '--mi-radius': `${props.radius}px`,
  '--mi-pill-h': `${PILL_HEIGHT}px`,
  '--mi-x': `${currentX.value}px`,
  '--mi-w': `${currentWidth.value}px`,
  '--mi-h': `${currentHeight.value}px`,
  '--mi-open-ease': openSpring.value.easing,
  '--mi-open-ms': `${openSpring.value.duration}ms`,
  '--mi-close-ease': CLOSE_SPRING.easing,
  '--mi-close-ms': `${CLOSE_SPRING.duration}ms`,
}))

function requestCollapse() {
  emit('update:expanded', false)
  emit('collapse')
}

onClickOutside(surfaceRef, () => {
  if (props.expanded && props.collapseOnOutsideClick) {
    requestCollapse()
  }
})

useEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key === 'Escape' && props.expanded && props.collapseOnEscape) {
    requestCollapse()
  }
})
</script>

<template>
  <div
    ref="slotRef"
    :data-state="props.expanded ? 'expanded' : 'collapsed'"
    :data-variant="props.variant"
    :data-ready="ready && reducedMotion !== 'reduce' ? 'true' : 'false'"
    :style="cssVars"
    :class="[
      'morph-island-slot relative mx-auto w-[min(350px,calc(100vw-2rem))]',
    ]"
  >
    <!-- Single unified morphing pill <-> card surface -->
    <div
      ref="surfaceRef"
      :class="[
        'morph-island-surface absolute top-0 overflow-hidden rounded-[var(--mi-radius)]',
        props.variant === 'glass'
          ? [
            'backdrop-blur-xl shadow-lg',
            'bg-neutral-50/90 dark:bg-neutral-900/90',
            'ring-1 ring-neutral-950/6 dark:ring-white/10',
            'text-neutral-900 dark:text-neutral-50',
          ]
          : [
            'bg-neutral-900 dark:bg-neutral-950',
            'shadow-[0_10px_28px_rgba(0,0,0,0.26)]',
            'ring-1 ring-white/10',
            'text-neutral-50',
          ],
      ]"
    >
      <!-- Single-mounted trigger slot: `w-max` when collapsed to measure intrinsic pill width -->
      <div :class="['morph-island-header flex w-full items-center px-3.5']">
        <div
          ref="triggerInnerRef"
          :class="[props.expanded ? 'w-full min-w-0' : 'w-max max-w-full']"
        >
          <slot name="trigger" />
        </div>
      </div>

      <!-- Expandable card body (`content-visibility: hidden` when collapsed) -->
      <div
        :data-visible="props.expanded ? 'true' : 'false'"
        :class="['morph-island-body w-full']"
      >
        <div
          ref="bodyMeasureRef"
          :class="['px-3.5 pb-3.5 pt-1']"
        >
          <slot />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.morph-island-slot {
  height: var(--mi-h, 40px);
  contain: layout style;
  transform: translateZ(0);
}

.morph-island-slot[data-ready="true"] {
  transition: height var(--mi-open-ms) var(--mi-open-ease);
}

.morph-island-slot[data-ready="true"][data-state="collapsed"] {
  transition: height var(--mi-close-ms) var(--mi-close-ease);
}

.morph-island-surface {
  left: var(--mi-x, 0px);
  width: var(--mi-w, 100%);
  height: var(--mi-h, 40px);
  contain: layout style;
  transform: translateZ(0);
}

.morph-island-slot[data-ready="true"] .morph-island-surface {
  transition:
    left var(--mi-open-ms) var(--mi-open-ease),
    width var(--mi-open-ms) var(--mi-open-ease),
    height var(--mi-open-ms) var(--mi-open-ease);
}

.morph-island-slot[data-ready="true"][data-state="collapsed"] .morph-island-surface {
  transition:
    left var(--mi-close-ms) var(--mi-close-ease),
    width var(--mi-close-ms) var(--mi-close-ease),
    height var(--mi-close-ms) var(--mi-close-ease);
}

.morph-island-header {
  height: var(--mi-pill-h, 40px);
}

.morph-island-body {
  opacity: 0;
  transform: translate3d(0, -4px, 0);
  pointer-events: none;
  contain: layout style paint;
}

.morph-island-body[data-visible="false"] {
  content-visibility: hidden;
  transition:
    opacity 90ms ease-in,
    transform 90ms ease-in;
}

.morph-island-body[data-visible="true"] {
  opacity: 1;
  transform: translate3d(0, 0, 0);
  pointer-events: auto;
  transition:
    opacity 200ms cubic-bezier(0.16, 1, 0.3, 1) 60ms,
    transform 220ms cubic-bezier(0.16, 1, 0.3, 1) 60ms;
}

@media (prefers-reduced-motion: reduce) {
  .morph-island-slot,
  .morph-island-surface,
  .morph-island-body {
    transition: none !important;
  }
}
</style>
