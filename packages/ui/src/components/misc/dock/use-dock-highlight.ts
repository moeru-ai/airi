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

/** The hover background on an item: a box in the dock, and the part of the box that shows. */
interface HighlightShape {
  x: number
  y: number
  width: number
  height: number
  clipPath: string
}

type Point = [x: number, y: number]

/** The radius of an edge that shows as a straight line. */
const STRAIGHT = 100_000

/** The inner edge at an end of the dock is a slight arc of this many button sizes. */
const INNER_EDGE = 2

/**
 * Draws a closed outline from four corners and the four edges between them, clockwise from the start of the top left
 * corner. Every shape has these eight arcs, so one shape can turn into the next. An edge can have no length.
 *
 * @param points The start of each arc. An arc ends where the next one starts.
 * @param radii The radius of each arc: corner, edge, corner, edge, and so on.
 */
function outlineOf(points: Point[], radii: number[]) {
  const [start, ...rest] = points
  const arcs = [...rest, start!].map(([x, y], index) => `A ${radii[index]} ${radii[index]} 0 0 1 ${x} ${y}`)
  return `path("M ${start!.join(' ')} ${arcs.join(' ')} Z")`
}

/** A box with round ends. */
function pillOutline(width: number, height: number) {
  const radius = Math.min(width, height) / 2
  // The edges of a circle have no length. They take the arc of an inner edge, so that edge keeps its arc while it closes.
  const edge = width === height ? width * INNER_EDGE : STRAIGHT
  const right = width - radius
  const bottom = height - radius
  return outlineOf(
    [[0, radius], [radius, 0], [right, 0], [width, radius], [width, bottom], [right, height], [radius, height], [0, bottom]],
    [radius, edge, radius, edge, radius, edge, radius, edge],
  )
}

/**
 * The part of a button at an end of the dock that an item shorter than the button covers.
 *
 * The outer arc is the circle of the button, so it follows the round end of the dock. The inner edge is a slight arc,
 * and the corners between them take a quarter of a button. Each arc runs smoothly into the next one.
 *
 * @param button The size of a button.
 * @param length The size of the item along the dock.
 * @param turns The quarter turns from the top to the end: 0 is the top, 1 the right, 2 the bottom, and 3 the left.
 */
function endOutline(button: number, length: number, turns: number) {
  const outer = button / 2
  const corner = button / 4
  const edge = button * INNER_EDGE
  // The center of the button is the origin, and the end is at the top. The center of the inner edge lies on the axis.
  const edgeY = length - outer - edge
  // A corner touches the outer arc and the inner edge from the inside. This gives its distance to both centers.
  const cornerY = (edgeY ** 2 + (outer - corner) ** 2 - (edge - corner) ** 2) / (2 * edgeY)
  const cornerX = Math.sqrt((outer - corner) ** 2 - cornerY ** 2)
  // Two arcs that touch meet on the line through their centers.
  const toOuter = outer / (outer - corner)
  const toEdge = edge / (edge - corner)
  const sideX = cornerX * toOuter
  const sideY = cornerY * toOuter
  const edgeX = cornerX * toEdge
  const edgeEndY = edgeY + (cornerY - edgeY) * toEdge

  const points: Point[] = [[-sideX, sideY], [0, -outer], [0, -outer], [sideX, sideY], [sideX, sideY], [edgeX, edgeEndY], [-edgeX, edgeEndY], [-sideX, sideY]]
  const radii = [outer, edge, outer, edge, corner, edge, corner, edge]
  // A quarter turn moves each corner to the place of the next one.
  const turned = <T>(list: T[]) => list.map((_, index) => list[(index - turns * 2 + 8) % 8]!)
  return outlineOf(
    turned(points).map(([x, y]) => {
      const [turnedX, turnedY] = ([[x, y], [-y, x], [-x, -y], [y, -x]] as const)[turns]!
      return [turnedX + outer, turnedY + outer]
    }),
    turned(radii),
  )
}

/**
 * The shape of the hover background on an item.
 *
 * An item takes a box of its own size with round ends. An item at an end of the dock can be shorter than a button, for
 * example a grip. It takes the box that a button has at that end, and shows the part that lies on the item.
 */
function shapeOn(item: HTMLElement, offset: { x: number, y: number }, dock: HTMLElement, vertical: boolean): HighlightShape {
  const { offsetWidth: width, offsetHeight: height } = item
  // An item is as wide as a button across the dock, so its place across the dock is the padding.
  const [button, padding] = vertical ? [width, offset.x] : [height, offset.y]
  const [length, start] = vertical ? [height, offset.y] : [width, offset.x]
  const end = (vertical ? dock.clientHeight : dock.clientWidth) - padding
  const atStart = start <= padding
  const atEnd = start + length >= end

  if (length >= button || atStart === atEnd)
    return { ...offset, width, height, clipPath: pillOutline(width, height) }

  const from = atStart ? start : start + length - button
  const turns = (vertical ? 0 : 3) + (atStart ? 0 : 2)
  return {
    x: vertical ? padding : from,
    y: vertical ? from : padding,
    width: button,
    height: button,
    clipPath: endOutline(button, length, turns % 4),
  }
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
export function useDockHighlight(
  dock: MaybeRefOrGetter<HTMLElement | null | undefined>,
  highlight: MaybeRefOrGetter<HTMLElement | null | undefined>,
  orientation: MaybeRefOrGetter<DockOrientation>,
) {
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

    const shape = shapeOn(target, offset, root, toValue(orientation) === 'vertical')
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
