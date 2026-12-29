<script setup lang="ts">
import { TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'

/**
 * The folded line of the chat: hits, a label, and an arrow that unfolds a neutral panel.
 * Tool call groups, the recipes of a message, and notices use it, so every folded line in the chat reads the same.
 */
const props = withDefaults(defineProps<{
  /** The icon classes of the hits. The `hits` slot replaces them, for example to animate each hit. */
  icons?: string[]
  /** Where the pill and its panel sit: under the reply, under the owner's message, or in the middle for a notice. */
  align?: 'start' | 'end' | 'center'
  /** How the pill and its panel paint their background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
  /**
   * Whether the panel has the neutral frame. A panel that is a card of its own leaves it out, so the card draws the only
   * border.
   */
  framed?: boolean
}>(), {
  icons: () => [],
  align: 'start',
  surface: 'translucent',
  framed: true,
})

// A parent can leave out `hits` and `default`. Vue renders the fallback hits, and `$slots.default` is then empty.
defineSlots<{
  /** Hits drawn by the parent. `hitClass` paints each one like the default hits. */
  hits: (props: { hitClass: string[] }) => unknown
  label: (props: Record<string, never>) => unknown
  /** The panel. A pill without it has nothing to unfold, so it shows no arrow and is plain text. */
  default: (props: Record<string, never>) => unknown
}>()

const open = defineModel<boolean>('open', { default: false })

const root = useTemplateRef<HTMLElement>('root')
const fold = useTemplateRef<HTMLElement>('fold')
const content = useTemplateRef<HTMLElement>('content')
/** The fold stays in the page until it is closed, so a press during the close turns the same element around. */
const folding = ref(false)
watch(open, () => folding.value = true, { flush: 'sync' })
const reducedMotion = usePreferredReducedMotion()
const foldDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)
const alignment = computed(() => props.align === 'end' ? 'items-end' : props.align === 'center' ? 'items-center' : 'items-start')

function widthOf(element: HTMLElement) {
  return Number.parseFloat(getComputedStyle(element).width)
}

let widthMotion: { element: HTMLElement, animation: Animation } | undefined

/**
 * Moves the end edge of the fold together with its bottom edge. `TransitionVertical` moves the height with the gap.
 *
 * In a narrow bubble the panel is wider than the pill, so the bubble takes its width from the fold. The content keeps its
 * final width from the first frame, and the edges of the fold reveal it.
 */
function moveWidth(element: HTMLElement, inner: HTMLElement, opens: boolean) {
  if (!root.value || !foldDuration.value)
    return
  // `TransitionVertical` also turns around a fold that still moves.
  if (widthMotion?.element === element && widthMotion.animation.playState === 'running') {
    widthMotion.animation.reverse()
    return
  }

  const innerWidth = widthOf(inner)
  const opened = widthOf(root.value)
  const { position } = element.style
  element.style.position = 'absolute'
  const closed = widthOf(root.value)
  element.style.position = position
  if (opened === closed)
    return

  inner.style.width = `${innerWidth}px`
  const animation = element.animate(
    { width: [closed, opened].map(width => `${width}px`) },
    { duration: foldDuration.value, easing: TRANSITION_VERTICAL_EASING, direction: opens ? 'normal' : 'reverse', fill: 'both' },
  )
  widthMotion = { element, animation }
  animation.onfinish = () => {
    // A closed fold leaves the page with its last width. An open one goes back to the width of its content.
    if (!open.value)
      return
    animation.cancel()
    inner.style.width = ''
  }
}

watch(open, async (opens) => {
  await nextTick()
  if (fold.value && content.value)
    moveWidth(fold.value, content.value, opens)
})

const HIT_CLASS = ['size-4.5 flex items-center justify-center rounded-full', 'bg-white/80 text-primary-600 dark:bg-primary-950/60 dark:text-primary-300']
</script>

<template>
  <!--
    The pill follows the theme color, so it reads as tappable. The unfolded panel is neutral,
    so it stays apart from the reply text whatever theme color the user picks.
  -->
  <div ref="root" :class="['max-w-full flex flex-col', alignment]">
    <!-- A pill without a panel only labels something, so it is no button. -->
    <!-- Each end padding equals the vertical padding, so the first hit and the chevron are concentric with the round ends. -->
    <!-- A pill without a panel ends with its label, which keeps a wider end padding. -->
    <component
      :is="$slots.default ? 'button' : 'span'"
      :type="$slots.default ? 'button' : undefined"
      :aria-expanded="$slots.default ? open : undefined"
      :class="[
        'max-w-full inline-flex items-center gap-1.5 rounded-full py-0.5 pl-0.5 text-xs',
        $slots.default ? 'pr-0.5' : 'pr-2',
        'outline-none transition-colors duration-200',
        'text-primary-700 dark:text-primary-100',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
        props.surface === 'opaque'
          ? 'bg-primary-100 shadow-md dark:bg-primary-900'
          : 'bg-primary-100/70 dark:bg-primary-900/50',
        $slots.default ? 'cursor-pointer hover:bg-primary-100 dark:hover:bg-primary-900/80' : '',
      ]"
      @click="open = !open"
    >
      <slot name="hits" :hit-class="HIT_CLASS">
        <span :class="['shrink-0 inline-flex items-center gap-0.5']" aria-hidden="true">
          <span
            v-for="(icon, index) in props.icons"
            :key="index"
            :class="HIT_CLASS"
          >
            <span :class="[icon, 'text-[11px]']" />
          </span>
        </span>
      </slot>
      <span :class="['min-w-0 truncate font-medium']">
        <slot name="label" />
      </span>
      <!-- The chevron sits in a box of the hit size, like the first hit at the other end. -->
      <span v-if="$slots.default" :class="['size-4.5 shrink-0 flex items-center justify-center']" aria-hidden="true">
        <span :class="['i-mingcute:down-line', 'text-xs', 'transition-transform duration-200', open ? 'rotate-180' : '']" />
      </span>
    </component>

    <!-- `persisted` leaves the enter and leave hooks to `v-show`. -->
    <TransitionVertical persisted :duration="foldDuration" @after-enter="folding = false" @after-leave="folding = false">
      <!-- The gap to the pill is a margin of the fold, so it opens and closes with the height. -->
      <!-- A card fills the row and clips itself. It shrinks with the fold, so its corners and shadow follow the moving edge. -->
      <div
        v-if="(open || folding) && $slots.default"
        v-show="open"
        ref="fold"
        :class="[
          'mt-1.5 w-full',
          props.framed
            ? [
              'rounded-xl p-1.5 text-start',
              'text-neutral-800 dark:text-neutral-100',
              props.surface === 'opaque'
                ? 'bg-neutral-100 shadow-md dark:bg-neutral-800'
                : 'bg-neutral-100/90 dark:bg-neutral-900/80',
            ]
            : 'flex flex-col !overflow-visible',
        ]"
      >
        <div ref="content" :class="['w-full flex flex-col', props.framed ? 'gap-0.5' : ['min-h-0', alignment]]">
          <slot />
        </div>
      </div>
    </TransitionVertical>
  </div>
</template>
