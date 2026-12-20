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
 * that reads `--fade-top` and `--fade-bottom`, for example
 * `mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]`.
 * The content fades itself, so the surface behind shows through in any theme. A blur layer over the edge showed a lighter
 * box on a translucent panel.
 *
 * Each fade grows with the hidden distance on its side, up to `SCROLL_EDGE_FADE_LENGTH`, and shrinks to nothing at the
 * end of the scroll, so an edge never appears or disappears in one step. A scroll, a resize, and a change of the content
 * measure again.
 *
 * @example
 * const fadeStyle = useScrollEdgeFade(scroller)
 * // The template binds `fadeStyle` as the style of the scroller, beside the mask class.
 */
export function useScrollEdgeFade(scroller: Readonly<Ref<HTMLElement | null | undefined>>) {
  const fade = reactive({ top: 0, bottom: 0 })

  function measure() {
    const element = scroller.value
    if (!element)
      return
    const hiddenBelow = Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop)
    fade.top = Math.min(SCROLL_EDGE_FADE_LENGTH, element.scrollTop)
    fade.bottom = Math.min(SCROLL_EDGE_FADE_LENGTH, hiddenBelow)
  }

  useEventListener(scroller, 'scroll', measure, { passive: true })
  useResizeObserver(scroller, measure)
  useMutationObserver(scroller, measure, { childList: true, subtree: true, characterData: true })

  return computed(() => ({ '--fade-top': `${fade.top}px`, '--fade-bottom': `${fade.bottom}px` }))
}
