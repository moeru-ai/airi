import type { Ref } from 'vue'

import { useEventListener, useMutationObserver, useResizeObserver } from '@vueuse/core'
import { computed, reactive } from 'vue'

/**
 * Longest fade at an edge in pixels, about one line of text. A list that scrolls a row into view keeps this much room,
 * so the row it shows stays clear of the fade.
 */
export const SCROLL_EDGE_FADE_LENGTH = 20

/**
 * The fades of a scroll container whose content fades out at each edge where it goes on. The container takes a mask
 * that reads `--fade-top` and `--fade-bottom`, or `--fade-start` and `--fade-end` for a container that scrolls sideways,
 * for example
 * `mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]`.
 * The content fades itself, so the surface behind shows through in any theme. A blur layer over the edge showed a lighter
 * box on a translucent panel.
 *
 * Each fade grows with the hidden distance on its side, up to `SCROLL_EDGE_FADE_LENGTH`, and shrinks to nothing at the
 * end of the scroll, so an edge never appears or disappears in one step. A scroll, a resize, and a change of the content
 * measure again.
 *
 * @param scroller The scroll container.
 * @param axis The direction of the scroll.
 * @param content The element that holds the content. Pass it when the content changes its size without a change of its
 * nodes, for example while a part of it folds.
 * @example
 * const fadeStyle = useScrollEdgeFade(scroller)
 * // The template binds `fadeStyle` as the style of the scroller, beside the mask class.
 */
export function useScrollEdgeFade(scroller: Readonly<Ref<HTMLElement | null | undefined>>, axis: 'x' | 'y' = 'y', content?: Readonly<Ref<HTMLElement | null | undefined>>) {
  const fade = reactive({ before: 0, after: 0 })

  function measure() {
    const element = scroller.value
    if (!element)
      return
    // `scrollLeft` counts down from 0 in a right-to-left page.
    const before = axis === 'x' ? Math.abs(element.scrollLeft) : element.scrollTop
    const hidden = axis === 'x' ? element.scrollWidth - element.clientWidth : element.scrollHeight - element.clientHeight
    fade.before = Math.min(SCROLL_EDGE_FADE_LENGTH, before)
    fade.after = Math.min(SCROLL_EDGE_FADE_LENGTH, Math.max(0, hidden - before))
  }

  useEventListener(scroller, 'scroll', measure, { passive: true })
  useResizeObserver(content ? [scroller, content] : scroller, measure)
  useMutationObserver(scroller, measure, { childList: true, subtree: true, characterData: true })

  return computed(() => axis === 'x'
    ? { '--fade-start': `${fade.before}px`, '--fade-end': `${fade.after}px` }
    : { '--fade-top': `${fade.before}px`, '--fade-bottom': `${fade.after}px` })
}
