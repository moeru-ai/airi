import type { VirtualizerHandle } from 'virtua/vue'
import type { Ref, ShallowRef } from 'vue'

import { useMutationObserver, useRafFn, useResizeObserver } from '@vueuse/core'
import { shallowRef, watch } from 'vue'

interface VirtualizerScrollOptions {
  /** The element that scrolls. */
  container: Readonly<Ref<HTMLElement | null>>
  /** Virtua handle that owns item measurement. */
  virtualizer: Readonly<ShallowRef<VirtualizerHandle | null>>
}

interface VirtualizerBottomAlignmentOptions {
  container: Readonly<Ref<HTMLElement | null>>
  itemCount: Readonly<Ref<number>>
  virtualizer: Readonly<ShallowRef<VirtualizerHandle | null>>
}

/**
 * Scrolls the history to its end once Virtua has measured its viewport.
 *
 * Virtua exposes its component handle before its internal ResizeObserver stores
 * a non-zero viewport size, and it measures new rows in the frame after they
 * mount. Each request waits for one complete frame with a measured viewport, so
 * the scroll lands at the end of measured rows and not at an estimated end. A
 * request that still waits can be dropped, for example when a hand scrolls in the
 * meantime.
 *
 * The scroll goes to the end of the container, so the space under the newest
 * message is in view too. It does not use the scroll commands of Virtua: they
 * align their target again at every change of an item size until no size
 * changes for 150 ms, and a streamed reply changes sizes all the time. That
 * held the history at the end while the reader scrolled away. After this
 * scroll, the caller keeps the end in view, because it knows the reader.
 * Source: the scroll scheduler of the container scroller in node_modules/virtua/lib/core/index.js (virtua 0.50.4).
 */
export function useVirtualizerScroll(
  { container, virtualizer }: VirtualizerScrollOptions,
) {
  let didObserveReadyFrame = false
  let pending = false
  const { pause, resume } = useRafFn(() => {
    const currentVirtualizer = virtualizer.value
    const currentContainer = container.value
    if (!pending) {
      pause()
      return
    }

    if (!currentVirtualizer || !currentContainer || currentVirtualizer.viewportSize <= 0) {
      didObserveReadyFrame = false
      return
    }

    // Virtua schedules its item measurements after it stores viewportSize, and measures new rows a frame after they
    // mount. Wait for one complete frame with a measured viewport before the scroll.
    if (!didObserveReadyFrame) {
      didObserveReadyFrame = true
      return
    }

    currentContainer.scrollTop = currentContainer.scrollHeight - currentContainer.clientHeight
    pending = false
    didObserveReadyFrame = false
    pause()
  }, { immediate: false })

  return {
    scrollToTail() {
      pending = true
      didObserveReadyFrame = false
      resume()
    },
    cancelScrollToTail() {
      pending = false
      didObserveReadyFrame = false
      pause()
    },
  }
}

/**
 * Bottom-aligns a virtualized list while its measured content is shorter than its viewport.
 *
 * The returned item props translate every mounted item by the same amount, so Virtua keeps
 * ownership of item measurement, absolute positioning, and overflow behavior.
 */
export function useVirtualizerBottomAlignment({
  container,
  itemCount,
  virtualizer,
}: VirtualizerBottomAlignmentOptions) {
  const bottomOffset = shallowRef(0)
  const renderedItems = shallowRef<HTMLElement[]>([])

  function align() {
    const currentVirtualizer = virtualizer.value
    const lastIndex = itemCount.value - 1
    if (!currentVirtualizer || lastIndex < 0 || currentVirtualizer.viewportSize <= 0) {
      bottomOffset.value = 0
      return
    }

    const contentSize = currentVirtualizer.getItemOffset(lastIndex) + currentVirtualizer.getItemSize(lastIndex)

    // NOTICE:
    // Virtua keeps its content root at least as tall as the viewport, even for a short list.
    // Its absolute item offsets therefore remain top-aligned when the history scrolls to its end.
    // Source: node_modules/virtua/src/core/store.ts getScrollSize and src/vue/Virtualizer.ts.
    // Remove this translation when Virtua provides native short-list bottom alignment.
    bottomOffset.value = Math.max(0, currentVirtualizer.viewportSize - contentSize)
  }

  const { pause, resume } = useRafFn(() => {
    align()
    pause()
  }, { immediate: false })

  // Virtua moves the items in the frame where a size changes. A translation a frame later shows them in a wrong place
  // once. Virtua observes the items first, so it has their new sizes here.
  function alignBeforePaint() {
    align()
    resume()
  }

  useMutationObserver(container, () => {
    renderedItems.value = Array.from(container.value?.querySelectorAll<HTMLElement>('.chat-message-item') ?? [])
    resume()
  }, { childList: true, subtree: true })
  useResizeObserver(container, alignBeforePaint)
  useResizeObserver(renderedItems, alignBeforePaint)
  watch([container, itemCount], resume, { flush: 'post', immediate: true })

  return {
    /** The message rows that the history renders now. */
    renderedItems,
    itemProps: () => ({
      style: {
        transform: bottomOffset.value > 0
          ? `translateY(max(0px, calc(${bottomOffset.value}px - var(--chat-history-bottom-inset, 0px))))`
          : undefined,
      },
    }),
  }
}
