<script setup lang="ts">
import type { TooltipContentProps } from 'reka-ui'

import type { DockSize, DockVariant } from './context'

import { computed, toRef, useTemplateRef } from 'vue'

import { dockHighlightClasses, dockIconOverlapClasses } from './classes'
import { provideDockContext } from './context'
import { useDockHighlight } from './use-dock-highlight'

/**
 * A pill that holds icon buttons, such as the dock of the floating chat. Its buttons take their size, the side of their
 * tooltips, and the surface of their tooltips from it.
 *
 * The dock draws one hover background, which moves to the item under the pointer. An item takes part when it has
 * `data-dock-item`: `icon` for an item with an icon, such as a `DockButton` or a grip, and `wide` for an item with text.
 * Two `icon` items side by side overlap a little, so their icons sit closer than their hover shapes. An item at an end
 * can be shorter than a button. Its background follows the round end of the dock.
 */
const props = withDefaults(defineProps<{
  /** @default 'horizontal' */
  orientation?: 'horizontal' | 'vertical'
  /**
   * `sm` and `md` buttons sit 2px inside the dock. `lg` buttons are 40px and sit 4px inside it, as the avatars of the
   * character rail, so the two can stand side by side.
   * @default 'sm'
   */
  size?: DockSize
  /**
   * Lays the items out from the end, for example so that a grip faces into the window. Use it instead of a reversed
   * flex direction, because the overlap of the items follows it.
   * @default false
   */
  reverse?: boolean
  /**
   * The surface. `default` is opaque. `blurry` is optional: it lets the background show through, for a dock over the
   * stage.
   * @default 'default'
   */
  variant?: DockVariant
  /**
   * The opacity of a `blurry` dock and its tooltips, from 0 to 1. Dark mode uses 0.1 less, as `OverlayButton` does.
   * @default 0.8
   */
  opacity?: number
  /** The background blur of a `blurry` dock and its tooltips, in pixels. @default 12 */
  blur?: number
  /**
   * The side of the tooltips of the buttons. Pick the side that faces into the window. A button can pick its own.
   * @default 'bottom' for a horizontal dock, and 'right' for a vertical dock
   */
  tooltipSide?: TooltipContentProps['side']
  /**
   * Draws the shadow. Turn it off when a parent draws it, for example around a clipped dock.
   * @default true
   */
  shadow?: boolean
  /**
   * Declares the open tooltips of the buttons as translucent surfaces, for example to draw native window glass behind
   * them. The dock itself registers nothing: its parent declares the dock element.
   */
  registerSurface?: (element: HTMLElement) => () => void
}>(), {
  orientation: 'horizontal',
  size: 'sm',
  reverse: false,
  variant: 'default',
  opacity: 0.8,
  blur: 12,
  tooltipSide: undefined,
  shadow: true,
  registerSurface: undefined,
})

provideDockContext({
  orientation: toRef(() => props.orientation),
  size: toRef(() => props.size),
  variant: toRef(() => props.variant),
  opacity: toRef(() => props.opacity),
  blur: toRef(() => props.blur),
  tooltipSide: computed(() => props.tooltipSide ?? (props.orientation === 'vertical' ? 'right' : 'bottom')),
  registerSurface: toRef(() => props.registerSurface),
})

const root = useTemplateRef<HTMLElement>('root')
const track = useTemplateRef<HTMLElement>('track')
const highlight = useTemplateRef<HTMLElement>('highlight')
useDockHighlight({ dock: root, track, highlight, orientation: () => props.orientation })

const directionClasses = computed(() => {
  if (props.orientation === 'vertical')
    return props.reverse ? 'flex-col-reverse' : 'flex-col'
  return props.reverse ? 'flex-row-reverse' : ''
})

// A `blurry` surface reads its opacity and blur from these variables.
const surfaceStyle = computed(() => props.variant === 'blurry'
  ? {
      '--dock-opacity': String(props.opacity),
      '--dock-dark-opacity': String(Math.max(0, props.opacity - 0.1)),
      '--dock-blur': `${props.blur}px`,
    }
  : undefined)
</script>

<template>
  <div
    ref="root"
    :style="surfaceStyle"
    :class="[
      // The dock wraps its buttons, also in a parent that stretches its children, and stays inside its parent, so an
      // item with `min-w-0`, such as a long name, can shrink. The buttons sit with no gap, and round buttons overlap.
      // The dock is its own stacking context, so the hover background lies over its fill and under its items.
      'relative isolate w-fit max-w-full flex items-center rounded-full',
      props.size === 'lg' ? 'p-1' : 'p-0.5',
      directionClasses,
      dockIconOverlapClasses(props.orientation, props.size, props.reverse),
      // The items keep their transitions of color, fill, opacity, and press scale, but not of their overlap margins.
      // A reversed dock, for example the Controls Island at another corner, gets its new layout in one frame.
      '[&_[data-dock-item]]:transition-property-[color,background-color,opacity,transform]',
      props.shadow ? 'shadow-md' : '',
      // A blurry dock has the fill of the other controls over the stage, such as `OverlayButton`.
      props.variant === 'blurry'
        ? [
          'bg-neutral-50/[var(--dock-opacity)] dark:bg-neutral-800/[var(--dock-dark-opacity)]',
          'backdrop-blur-[var(--dock-blur)]',
        ]
        : 'bg-white dark:bg-neutral-900',
    ]"
  >
    <!--
      The one hover background. It fades on linear time and slides on an ease-out curve, at the speed of the hover
      fill that it replaces. `useDockHighlight` places it. The box around it lies at the padding of the dock and cuts
      the part that reaches past the round ends.
    -->
    <span
      ref="track"
      aria-hidden="true"
      :class="[
        'pointer-events-none absolute -z-1 overflow-hidden rounded-full',
        props.size === 'lg' ? 'inset-1' : 'inset-0.5',
      ]"
    >
      <span
        ref="highlight"
        :class="[
          'absolute left-0 top-0 opacity-0',
          '[transition:opacity_150ms_linear,transform_150ms_ease-out,width_150ms_ease-out,height_150ms_ease-out,clip-path_150ms_ease-out]',
          'motion-reduce:transition-none',
          dockHighlightClasses(props.variant),
        ]"
      />
    </span>
    <slot />
  </div>
</template>
