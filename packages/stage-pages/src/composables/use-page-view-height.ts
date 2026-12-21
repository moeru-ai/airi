import { useEventListener, useResizeObserver } from '@vueuse/core'
import { onMounted, shallowRef } from 'vue'

/** The nearest ancestor that scrolls the page. A page that the window scrolls has none. */
function scrollParentOf(element: HTMLElement | null) {
  for (let node = element?.parentElement; node; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY))
      return node
  }
  return undefined
}

/**
 * The height in pixels of the visible part of the page around `root`.
 *
 * It is 0 until the component is mounted, and right before the first paint after that. A page whose parts take their
 * size from it draws them once it is known, so they do not resize after they show.
 */
export function usePageViewHeight(root: () => HTMLElement | null) {
  const scroller = shallowRef<HTMLElement>()
  const height = shallowRef(0)

  function measure() {
    height.value = scroller.value?.clientHeight ?? window.innerHeight
  }
  onMounted(() => {
    scroller.value = scrollParentOf(root())
    measure()
  })
  useResizeObserver(scroller, measure)
  useEventListener('resize', measure)

  return height
}
