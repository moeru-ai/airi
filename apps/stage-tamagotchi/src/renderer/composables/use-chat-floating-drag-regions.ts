import type { MaybeRefOrGetter } from 'vue'

import { paintsBackground } from '@proj-airi/stage-ui/components'
import { useEventListener } from '@vueuse/core'
import { shallowRef, toValue } from 'vue'

import { handJitter } from './use-chat-floating-click-through'

const controlSelector = 'button, a[href], input, select, textarea, [role="button"]'

/**
 * The part of a region that a press holds: the outermost island between the target and the region, else the control.
 * A blank point of the region has none.
 */
function heldPart(target: Element, region: HTMLElement) {
  let island: HTMLElement | undefined
  let control: HTMLElement | undefined
  for (let element: Element | null = target; element && element !== region; element = element.parentElement) {
    if (!(element instanceof HTMLElement))
      continue
    if (!control && element.matches(controlSelector))
      control = element
    if (paintsBackground(getComputedStyle(element)))
      island = element
  }
  return island ?? control
}

/**
 * Moves the floating chat from its bars and islands, as the window of a native app moves from its title bar.
 *
 * Mark a region with `data-window-drag`:
 * - A press on a blank point of the region moves the window at once.
 * - A press on an island or a control in the region keeps its click. When the hand moves past its shake before the
 *   release, the window moves from the point of the press, the cursor closes, and the release does not click.
 *
 * As in a title bar, the text and the images of a region do not select or drag. The style of the page sets that.
 * The page owns the move of the window, so it starts, steps, and ends the drag through the callbacks.
 */
export function useChatFloatingDragRegions(options: {
  root: MaybeRefOrGetter<HTMLElement | null | undefined>
  /** Whether a grip or a resize handle holds the pointer already. */
  held: () => boolean
  /** Starts to move the window from the press. The element takes the pointer capture. */
  start: (press: PointerEvent, element: HTMLElement) => void
  move: (event: PointerEvent) => void
  end: () => void
}) {
  /** Whether an island or a control moves the window. The cursor shows a closed hand. */
  const grabbing = shallowRef(false)
  /** A press on an island or a control that has not moved past the shake of the hand yet. */
  let press: { event: PointerEvent, part: HTMLElement } | undefined
  /** Whether a region moves the window now. */
  let dragging = false
  let capturedElement: HTMLElement | undefined
  let capturedPointerId: number | undefined
  let swallowClick = false

  useEventListener(options.root, 'pointerdown', (event: PointerEvent) => {
    swallowClick = false
    press = undefined
    if (!event.isPrimary || event.button !== 0 || options.held() || !(event.target instanceof Element))
      return
    const region = event.target.closest<HTMLElement>('[data-window-drag]')
    if (!region || !toValue(options.root)?.contains(region))
      return

    const part = heldPart(event.target, region)
    if (part) {
      press = { event, part }
      return
    }
    options.start(event, region)
    capturedElement = region
    capturedPointerId = event.pointerId
    dragging = true
  })

  // The window stays still until the drag starts, so a move past the shake of the hand starts it.
  useEventListener(window, 'pointermove', (event: PointerEvent) => {
    if (!press || event.pointerId !== press.event.pointerId
      || Math.hypot(event.screenX - press.event.screenX, event.screenY - press.event.screenY) <= handJitter) {
      return
    }
    const { event: pressEvent, part } = press
    press = undefined
    // A level that closes during the press removes the part, and a removed element cannot take the pointer.
    if (!part.isConnected || event.buttons === 0)
      return
    options.start(pressEvent, part)
    capturedElement = part
    capturedPointerId = pressEvent.pointerId
    dragging = true
    grabbing.value = true
    swallowClick = true
    options.move(event)
  })

  // The element that a drag holds takes the pointer capture, so its moves and its release come here.
  useEventListener(options.root, 'pointermove', (event: PointerEvent) => {
    if (dragging)
      options.move(event)
  })
  // The page can end the move by itself, for example on a release that misses the window, and then the capture can
  // end without an event. So every release path ends the drag here too.
  function endDrag() {
    press = undefined
    if (!dragging)
      return
    dragging = false
    capturedElement = undefined
    capturedPointerId = undefined
    grabbing.value = false
    options.end()
  }
  // A touch press gives implicit capture to the inner target. Taking capture on
  // the outer region or island fires a bubbling lostpointercapture on that child.
  useEventListener(options.root, 'lostpointercapture', (event: PointerEvent) => {
    if (event.target !== capturedElement || event.pointerId !== capturedPointerId)
      return
    endDrag()
  })
  useEventListener(window, 'pointerup', endDrag)
  useEventListener(window, 'pointercancel', endDrag)
  useEventListener(window, 'blur', endDrag)

  useEventListener(options.root, 'click', (event: MouseEvent) => {
    if (!swallowClick)
      return
    swallowClick = false
    event.stopPropagation()
    event.preventDefault()
  }, { capture: true })
  // A key can click a focused button. Only the release of a drag is swallowed.
  useEventListener(options.root, 'keydown', () => swallowClick = false, { capture: true })

  return { grabbing }
}
