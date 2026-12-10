<script setup lang="ts">
import type { MorphIslandProps } from './types'

import { onClickOutside, useElementSize, useEventListener, usePreferredReducedMotion } from '@vueuse/core'
import { computed, ref, useTemplateRef, watch } from 'vue'

import { springEasing } from '../../animations/spring'

/**
 * Dynamic Island-style floating container that morphs a single unified pill into
 * a single unified card using a fixed-width outer slot and Sileo-style CSS spring
 * transitions (`contain: layout style`, zero parent centering drift, and asymmetric
 * open/close damped springs).
 *
 * Only the edge of the shape moves. The body stands still at its open place in the slot,
 * and the edge reveals it while the card opens and covers it while the card closes. The
 * row of the trigger rides the edge, so the pill becomes the head of the card.
 *
 * A press on the head of the pill grows it a little toward the card that it opens into,
 * and the open spring takes it on from there. A press that opens nothing lets it go back.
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
/** How far a press grows the pill, in px: wider and taller, toward the card. A tap is light, so it is a hint only. */
const PRESS_GROWTH = { width: 6, height: 3 }

const GLASS_OPEN_SPRING = springEasing(0.18, 340)
const LIQUID_OPEN_SPRING = springEasing(0.24, 380)
const CLOSE_SPRING = springEasing(0, 240)

const reducedMotion = usePreferredReducedMotion()
const slotRef = useTemplateRef<HTMLElement>('slotRef')
const surfaceRef = useTemplateRef<HTMLElement>('surfaceRef')
const headerRef = useTemplateRef<HTMLElement>('headerRef')
const triggerInnerRef = useTemplateRef<HTMLElement>('triggerInnerRef')
const bodyMeasureRef = useTemplateRef<HTMLElement>('bodyMeasureRef')

const { width: slotWidth } = useElementSize(slotRef, undefined, { box: 'border-box' })
const { width: measuredTriggerWidth } = useElementSize(triggerInnerRef, undefined, { box: 'border-box' })
const { height: measuredBodyHeight } = useElementSize(bodyMeasureRef, undefined, { box: 'border-box' })

const cachedPillWidth = ref(0)
const ready = ref(false)
/**
 * Whether the body is drawn. It stays drawn while the card closes, and hides when the shape
 * has closed. It hides with `visibility`, so its height still measures for the next open.
 */
const bodyDrawn = ref(props.expanded)
const animated = computed(() => ready.value && reducedMotion.value !== 'reduce')
/** Whether a press on the head of the closed pill holds it a little grown. */
const pressing = ref(false)

watch(() => props.expanded, (expanded) => {
  if (expanded || !animated.value)
    bodyDrawn.value = expanded
})

function hideClosedBody(event: TransitionEvent) {
  if (event.target === surfaceRef.value && event.propertyName === 'height' && !props.expanded)
    bodyDrawn.value = false
}

// A press on the body is a press on its own controls, so only the head answers.
useEventListener(headerRef, 'pointerdown', () => {
  if (!props.expanded && animated.value)
    pressing.value = true
})
useEventListener(headerRef, ['pointerup', 'pointercancel', 'pointerleave'], () => {
  // The click of the press comes after this event, and an open takes the pill on from its grown size.
  setTimeout(() => {
    pressing.value = false
  })
})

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
// The collapsed trigger takes its own width, up to the room of the slot. Its cap comes from the slot, never from the
// pill, so the pill can grow again after a narrow trigger.
const pillWidth = computed(() => {
  const measured = measuredTriggerWidth.value > 0 ? Math.ceil(measuredTriggerWidth.value + TRIGGER_HORIZONTAL_PADDING) : 0
  return Math.min(outerWidth.value, Math.max(PILL_HEIGHT, cachedPillWidth.value || measured))
})
const bodyHeight = computed(() => Math.max(72, Math.ceil(measuredBodyHeight.value)))

const currentWidth = computed(() => {
  if (props.expanded)
    return outerWidth.value
  return Math.min(outerWidth.value, pillWidth.value + (pressing.value ? PRESS_GROWTH.width : 0))
})
const currentHeight = computed(() => {
  if (props.expanded)
    return PILL_HEIGHT + bodyHeight.value
  return PILL_HEIGHT + (pressing.value ? PRESS_GROWTH.height : 0)
})
const currentX = computed(() => Math.max(0, (outerWidth.value - currentWidth.value) / 2))
const openSpring = computed(() => props.variant === 'liquid' ? LIQUID_OPEN_SPRING : GLASS_OPEN_SPRING)

const cssVars = computed(() => ({
  '--mi-radius': `${props.radius}px`,
  '--mi-outer-w': `${outerWidth.value}px`,
  '--mi-trigger-max-w': `${outerWidth.value - TRIGGER_HORIZONTAL_PADDING}px`,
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
      // The slot spans the whole row, so only the surface takes the pointer, and the row beside the pill stays usable.
      'morph-island-slot pointer-events-none relative mx-auto w-[min(350px,calc(100vw-2rem))]',
    ]"
  >
    <!-- Single unified morphing pill <-> card surface -->
    <div
      ref="surfaceRef"
      :class="[
        'morph-island-surface pointer-events-auto absolute top-0 overflow-hidden rounded-[var(--mi-radius)]',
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
      @transitionend="hideClosedBody"
    >
      <!-- Single-mounted trigger slot: `w-max` when collapsed to measure intrinsic pill width -->
      <div ref="headerRef" :class="['morph-island-header flex w-full items-center px-3.5']">
        <div
          ref="triggerInnerRef"
          :class="[props.expanded ? 'w-full min-w-0' : 'w-max max-w-[var(--mi-trigger-max-w)]']"
        >
          <slot name="trigger" />
        </div>
      </div>

      <!-- Expandable card body. It takes no focus while the card is closed or closing. -->
      <div
        :data-visible="props.expanded ? 'true' : 'false'"
        :data-drawn="bodyDrawn ? 'true' : 'false'"
        :inert="!props.expanded"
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
  /* The body keeps its open width and its open place in the slot: its offset undoes the move of the surface. */
  width: var(--mi-outer-w, 100%);
  margin-left: calc(-1 * var(--mi-x, 0px));
  pointer-events: none;
  contain: layout style paint;
}

.morph-island-body[data-drawn="false"] {
  visibility: hidden;
}

.morph-island-body[data-visible="true"] {
  pointer-events: auto;
}

/* The offset takes the timing of the surface, so the two moves cancel in every frame. */
.morph-island-slot[data-ready="true"] .morph-island-body {
  transition: margin-left var(--mi-open-ms) var(--mi-open-ease);
}

.morph-island-slot[data-ready="true"][data-state="collapsed"] .morph-island-body {
  transition: margin-left var(--mi-close-ms) var(--mi-close-ease);
}

@media (prefers-reduced-motion: reduce) {
  .morph-island-slot,
  .morph-island-surface,
  .morph-island-body {
    transition: none !important;
  }
}
</style>
