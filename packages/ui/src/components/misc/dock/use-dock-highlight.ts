import type { MaybeRefOrGetter } from 'vue'

import { useEventListener, useMutationObserver, useResizeObserver } from '@vueuse/core'
import { toValue } from 'vue'

const itemSelector = '[data-dock-item]'

/** The offset of an item from the dock, without the transforms of the dock or its parents. */
function offsetWithin(item: HTMLElement, dock: HTMLElement) {
  let x = 0
  let y = 0
  let current: HTMLElement | null = item
  while (current && current !== dock) {
    x += current.offsetLeft
    y += current.offsetTop
    current = current.offsetParent as HTMLElement | null
  }

  // An item that is not inside the dock has no offset from it.
  return current === dock ? { x, y } : undefined
}

/**
 * Moves the one hover background of a dock to the item under the pointer.
 *
 * The background shows at the hovered item and takes its size. Between two items it slides, and it changes size when
 * it reaches an item of another shape. It appears in place when the pointer enters the dock, and fades in place when
 * the pointer leaves. While the menu of an item is open, the background stays on that item.
 *
 * The background takes no pointer input, and an item can have no fill of its own, so two fills never stack.
 */
export function useDockHighlight(dock: MaybeRefOrGetter<HTMLElement | null | undefined>, highlight: MaybeRefOrGetter<HTMLElement | null | undefined>) {
  let hovered: HTMLElement | undefined

  function itemFrom(target: EventTarget | null) {
    const root = toValue(dock)
    if (!root || !(target instanceof Element))
      return undefined

    const item = target.closest<HTMLElement>(itemSelector)
    return item && root.contains(item) ? item : undefined
  }

  function update() {
    const root = toValue(dock)
    const element = toValue(highlight)
    if (!root || !element)
      return

    if (hovered && !root.contains(hovered))
      hovered = undefined

    const target = hovered ?? root.querySelector<HTMLElement>(`${itemSelector}[aria-expanded="true"]`) ?? undefined
    const offset = target ? offsetWithin(target, root) : undefined
    if (!target || !offset) {
      element.style.opacity = '0'
      return
    }

    // A hidden background moves to the item at once, so it fades in there and does not slide in from the last item.
    // A background that still fades out slides on from where it is.
    const hidden = getComputedStyle(element).opacity === '0'
    if (hidden) {
      element.style.transitionProperty = 'opacity'
    }

    element.style.width = `${target.offsetWidth}px`
    element.style.height = `${target.offsetHeight}px`
    element.style.transform = `translate(${offset.x}px, ${offset.y}px)`

    if (hidden) {
      // Commits the new place before the transitions of the place come back.
      void element.offsetWidth
      element.style.transitionProperty = ''
    }

    element.style.opacity = '1'
  }

  useEventListener(dock, 'pointerover', (event: PointerEvent) => {
    // A touch has no hover, so a tap does not leave the background behind.
    if (event.pointerType === 'touch')
      return

    // Over the padding or a separator, the background stays on the last item, so it does not flicker between items.
    const item = itemFrom(event.target)
    if (!item || item === hovered)
      return

    hovered = item
    update()
  })

  useEventListener(dock, 'pointerleave', () => {
    hovered = undefined
    update()
  })

  // A menu that opens or closes moves the background to its trigger, or lets it go.
  useMutationObserver(dock, update, { subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
  // An item that changes size, for example a title that changes, keeps the background on its edges.
  useResizeObserver(dock, update)
}
