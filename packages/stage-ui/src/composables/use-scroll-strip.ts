import type { MaybeRefOrGetter, ShallowRef } from 'vue'

import { useEventListener, usePreferredReducedMotion, useResizeObserver } from '@vueuse/core'
import { computed, onMounted, shallowRef, toValue } from 'vue'

/**
 * A row of pages, one page wide, that scrolls with snap points. A swipe, a trackpad, the keys, and a click all move the
 * pages by one scroll, so every way to change the page plays the same motion. A jump of three pages scrolls past the
 * pages between them.
 *
 * `position` is the scroll in pages, for example 1.5 halfway between the second and the third page, and it follows the
 * scroll in every frame. A part that shows the page, such as a pill or a dot, reads it, so it moves with the pages and
 * has no motion of its own. `height` does the same for the row: halfway between two pages, it is halfway between their
 * heights, so the row never shows blank space under a short page and never jumps.
 *
 * Use when:
 * - Pages of one thing show one at a time: the pages of a card, its tabs, or the steps of questions.
 *
 * Expects:
 * - The track is `flex items-start snap-x snap-mandatory overflow-x-auto overflow-y-hidden` with `height` as its height,
 *   and each page is `w-full shrink-0 snap-start`.
 * - The parent of the track holds the strip and its controls, such as the tabs or the dots. A sideways move over it
 *   stays in the strip.
 */
export function useScrollStrip(track: Readonly<ShallowRef<HTMLElement | null>>, count: MaybeRefOrGetter<number>, start: MaybeRefOrGetter<number> = 0) {
  const reducedMotion = usePreferredReducedMotion()
  const position = shallowRef(toValue(start))

  function clamp(page: number) {
    return Math.min(Math.max(page, 0), Math.max(toValue(count) - 1, 0))
  }

  /** The page that most of the track shows. */
  const index = computed(() => clamp(Math.round(position.value)))

  const heights = shallowRef<number[]>([])
  const pages = computed(() => [...(track.value?.children ?? [])] as HTMLElement[])
  function measureHeights() {
    heights.value = pages.value.map(page => page.offsetHeight)
  }
  useResizeObserver(pages, measureHeights)
  const height = computed(() => {
    const all = heights.value
    if (!all.length)
      return undefined
    const page = Math.min(Math.max(position.value, 0), all.length - 1)
    const from = all[Math.floor(page)]!
    const to = all[Math.min(Math.floor(page) + 1, all.length - 1)]!
    return `${from + (to - from) * (page - Math.floor(page))}px`
  })

  useEventListener(track, 'scroll', () => {
    const element = track.value
    if (element && element.clientWidth > 0)
      position.value = element.scrollLeft / element.clientWidth
  }, { passive: true })

  /** The last page that a strip in a hidden place got. It goes there once it has a width. */
  let waiting: MaybeRefOrGetter<number> | undefined

  /** Shows a page at once, without a scroll to it. A strip that scrolls over this page now goes on. */
  function jump(page: MaybeRefOrGetter<number>) {
    const element = track.value
    if (!element?.clientWidth) {
      waiting = page
      return
    }
    waiting = undefined
    if (Math.round(element.scrollLeft / element.clientWidth) !== clamp(toValue(page)))
      element.scrollLeft = clamp(toValue(page)) * element.clientWidth
  }

  // The first frame shows the start page at its height, without a scroll to it. A resize reports after the first layout,
  // where a virtual list around the row, such as the chat history, measures it and moves its scroll by the difference.
  onMounted(() => {
    jump(start)
    measureHeights()
  })
  useResizeObserver(track, () => {
    if (waiting !== undefined)
      jump(waiting)
  })

  function show(page: number) {
    const element = track.value
    const left = clamp(page) * (element?.clientWidth ?? 0)
    if (!element || Math.abs(element.scrollLeft - left) < 1)
      return
    element.scrollTo({ left, behavior: reducedMotion.value === 'reduce' ? 'auto' : 'smooth' })
  }

  // A sideways move over the strip, on its pages or on the controls around them, belongs to the strip. It does not
  // reach the message around the strip, where a sideways swipe starts a reply. An up or down move still reaches the
  // history.
  const area = computed(() => track.value?.parentElement)
  const several = () => toValue(count) > 1
  useEventListener(area, 'wheel', (event: WheelEvent) => {
    if (several() && Math.abs(event.deltaX) > Math.abs(event.deltaY))
      event.stopPropagation()
  }, { passive: true })
  let touchStart: { x: number, y: number } | undefined
  useEventListener(area, 'touchstart', (event: TouchEvent) => {
    const touch = event.touches.length === 1 ? event.touches[0] : undefined
    touchStart = touch && { x: touch.clientX, y: touch.clientY }
  }, { passive: true })
  useEventListener(area, 'touchmove', (event: TouchEvent) => {
    const touch = event.touches[0]
    if (several() && touchStart && touch && Math.abs(touch.clientX - touchStart.x) > Math.abs(touch.clientY - touchStart.y))
      event.stopPropagation()
  }, { passive: true })

  return { position, index, height, show, jump }
}
