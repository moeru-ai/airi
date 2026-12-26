import type { Ref } from 'vue'

import { useResizeObserver } from '@vueuse/core'
import { clamp } from 'es-toolkit'
import { computed, onMounted, shallowRef } from 'vue'

/**
 * The style of a pill that marks the tab of the page that a `useScrollStrip` shows. The pill has no transition: in every
 * frame it lies between the two tabs around `position`, in the share that the scroll has crossed. So a swipe, a click,
 * and a jump over several pages move it exactly as far as the pages, and it stops when they stop.
 *
 * Expects:
 * - The list is positioned, and its tabs have `role="tab"`, one for each page, in their order and in one row.
 */
export function useStripIndicator(list: Readonly<Ref<HTMLElement | null | undefined>>, position: Readonly<Ref<number>>) {
  const boxes = shallowRef<{ left: number, width: number }[]>([])
  const row = shallowRef({ top: 0, height: 0 })

  function measure() {
    const tabs = [...(list.value?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])]
    boxes.value = tabs.map(tab => ({ left: tab.offsetLeft, width: tab.offsetWidth }))
    row.value = { top: tabs[0]?.offsetTop ?? 0, height: tabs[0]?.offsetHeight ?? 0 }
  }
  onMounted(measure)
  // The tabs change width with the list.
  useResizeObserver(list, measure)

  return computed(() => {
    const all = boxes.value
    const last = all.length - 1
    if (last < 0)
      return { opacity: '0' }
    const page = clamp(position.value, 0, last)
    const from = all[Math.floor(page)]!
    const to = all[Math.min(Math.floor(page) + 1, last)]!
    const share = page - Math.floor(page)
    const mix = (a: number, b: number) => a + (b - a) * share
    return {
      transform: `translate(${mix(from.left, to.left)}px, ${row.value.top}px)`,
      width: `${mix(from.width, to.width)}px`,
      height: `${row.value.height}px`,
    }
  })
}
