import type { Ref } from 'vue'

import { useResizeObserver } from '@vueuse/core'
import { computed, onMounted, shallowRef } from 'vue'

interface TabBox {
  left: number
  top: number
  width: number
  height: number
}

/**
 * The style of a pill that marks the tab of the page that a `useScrollStrip` shows. The pill has no transition: in every
 * frame it lies between the two tabs around `position`, in the share that the scroll has crossed. So a swipe, a click,
 * and a jump over several pages move it exactly as far as the pages, and it stops when they stop.
 *
 * A page after the last tab, such as a summary, has no tab. On the way there the pill fades out with the scroll.
 *
 * Expects:
 * - The list is positioned, and its tabs have `role="tab"`, in the order of the pages.
 */
export function useStripIndicator(list: Readonly<Ref<HTMLElement | null | undefined>>, position: Readonly<Ref<number>>) {
  const boxes = shallowRef<TabBox[]>([])

  function measure() {
    const tabs = list.value?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []
    boxes.value = [...tabs].map(tab => ({ left: tab.offsetLeft, top: tab.offsetTop, width: tab.offsetWidth, height: tab.offsetHeight }))
  }
  onMounted(measure)
  // Tabs wrap to a new row and change width with the list.
  useResizeObserver(list, measure)

  return computed(() => {
    const all = boxes.value
    const last = all.length - 1
    if (last < 0)
      return { opacity: '0' }
    const page = Math.max(position.value, 0)
    const from = all[Math.min(Math.floor(page), last)]!
    const to = all[Math.min(Math.floor(page) + 1, last)]!
    const share = page >= last ? 0 : page - Math.floor(page)
    const mix = (a: number, b: number) => a + (b - a) * share
    return {
      transform: `translate(${mix(from.left, to.left)}px, ${mix(from.top, to.top)}px)`,
      width: `${mix(from.width, to.width)}px`,
      height: `${mix(from.height, to.height)}px`,
      opacity: String(page > last ? Math.max(0, 1 - (page - last)) : 1),
    }
  })
}
