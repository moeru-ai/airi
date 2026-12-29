import type { MaybeRefOrGetter } from 'vue'

import type { DockOrientation } from './context'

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

/** The hover background on an item: a box that starts at the padding of the dock, and the part of the box that shows. */
interface HighlightShape {
  x: number
  y: number
  width: number
  height: number
  /** Always an `inset()` with round corners, so one shape can turn into the next. */
  clipPath: string
}

/**
 * The shape of the hover background on an item.
 *
 * An item takes a box of its own size with round ends. An item at an end of the dock can be shorter than a button, for
 * example a grip. It takes the box of a button that reaches past the end, and the track cuts it there. So the outer edge
 * follows the round end of the dock, with the padding of the dock around it. The inner corners take a quarter of a
 * button, as the round end of a pill that is half a button high.
 *
 * @param track The box at the padding of the dock, with the round ends of the dock.
 */
function shapeOn(item: HTMLElement, offset: { x: number, y: number }, track: HTMLElement, vertical: boolean): HighlightShape {
  const x = offset.x - track.offsetLeft
  const y = offset.y - track.offsetTop
  const { offsetWidth: width, offsetHeight: height } = item
  const start = vertical ? y : x
  const length = vertical ? height : width
  const room = vertical ? track.clientHeight : track.clientWidth
  // Across the dock, the track is as wide as a button.
  const button = vertical ? track.clientWidth : track.clientHeight
  const atStart = start <= 0
  const atEnd = start + length >= room

  if (length >= button || atStart === atEnd) {
    const radius = `${Math.min(width, height) / 2}px`
    return { x, y, width, height, clipPath: `inset(0px 0px 0px 0px round ${radius} ${radius} ${radius} ${radius})` }
  }

  const outer = button / 2
  const inner = button / 4
  // The inner corners touch the round end of the dock from the inside, so the sides move in until the circles meet.
  const pastEnd = length - outer
  const side = outer - inner - Math.sqrt((outer - inner) ** 2 - (pastEnd - inner) ** 2)
  const from = atStart ? length - button : start
  const [first, last] = atStart ? [outer, inner] : [inner, outer]
  return vertical
    ? { x, y: from, width: button, height: button, clipPath: `inset(0px ${side}px 0px ${side}px round ${first}px ${first}px ${last}px ${last}px)` }
    : { x: from, y, width: button, height: button, clipPath: `inset(${side}px 0px ${side}px 0px round ${first}px ${last}px ${last}px ${first}px)` }
}

/**
 * Moves the one hover background of a dock to the item under the pointer.
 *
 * The background shows at the hovered item and takes its shape. Between two items it slides, and it changes shape when
 * it reaches an item of another shape. It appears in place when the pointer enters the dock, and fades in place when
 * the pointer leaves. While the menu of an item is open, the background stays on that item.
 *
 * The background takes no pointer input, and an item can have no fill of its own, so two fills never stack.
 */
export function useDockHighlight(options: {
  dock: MaybeRefOrGetter<HTMLElement | null | undefined>
  /** The box at the padding of the dock. It holds the background and cuts it at the round ends. */
  track: MaybeRefOrGetter<HTMLElement | null | undefined>
  highlight: MaybeRefOrGetter<HTMLElement | null | undefined>
  orientation: MaybeRefOrGetter<DockOrientation>
}) {
  const { dock, track, highlight, orientation } = options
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
    const box = toValue(track)
    const element = toValue(highlight)
    if (!root || !box || !element)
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

    const shape = shapeOn(target, offset, box, toValue(orientation) === 'vertical')
    element.style.width = `${shape.width}px`
    element.style.height = `${shape.height}px`
    element.style.clipPath = shape.clipPath
    element.style.transform = `translate(${shape.x}px, ${shape.y}px)`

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
