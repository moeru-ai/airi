import type { Point, Rectangle, Size } from 'electron'

import type { DisplayArea } from '../../../shared/utils/electron/display'

import { clampBoundsWithinRect, findDominantDisplayArea } from '../../../shared/utils/electron/display'

/**
 * Where a chat attaches before the user moves it: on the left of the main window, with the bottom edges in line, so the
 * chat grows upward beside the character.
 *
 * @example
 * defaultAttachedOffset({ width: 450, height: 600 }, { width: 520, height: 640 })
 * // => { x: -520, y: -40 }
 */
export function defaultAttachedOffset(main: Size, chat: Size): Point {
  return { x: -chat.width, y: main.height - chat.height }
}

/**
 * Room an attached chat needs beyond a fit before it returns to where the user attached it, in pixels. Without it, a
 * main window resting on the threshold would move the chat back and forth on every small move.
 */
const returnMargin = 24

/**
 * Chooses where an attached chat stays while the main window moves, from the top left corner of the main window.
 *
 * On macOS the window server drags the main window and moves the chat with it, and it reports a move about nine times a
 * second. A chat that changed its offset on every report, for example to stay below the menu bar, would move in visible
 * steps. The offset therefore stays the same while it fits. One that stops fitting changes once, to a place that the rest
 * of the move does not push out again. In the order of preference: where the user attached it, the mirror image of that,
 * the same edge with the chat in line with the main window, the edge across from it, and the edges around the corner. A
 * better place takes the chat back once it fits with {@link returnMargin} to spare.
 *
 * `undefined` means that the work area has no such place.
 *
 * @example
 * followingOffset({ x: 1200, y: 200, width: 242, height: 292 }, { width: 440, height: 520 }, { x: 0, y: 25, width: 1920, height: 1100 }, { x: -100, y: -520 }, { x: -100, y: -520 })
 * // => { x: -100, y: 292 }
 */
export function followingOffset(main: Rectangle, chat: Size, workArea: Rectangle, attached: Point, current: Point): Point | undefined {
  const room = ({ x, y }: Point) => ({
    left: main.x + x - workArea.x,
    top: main.y + y - workArea.y,
    right: workArea.x + workArea.width - main.x - x - chat.width,
    bottom: workArea.y + workArea.height - main.y - y - chat.height,
  })
  // A place on an arc has fractions. Less than half a pixel outside is inside, because windows take whole pixels.
  const fits = (offset: Point) => Object.values(room(offset)).every(side => side > -0.5)
  const back = room(attached)
  const mirrored = { x: main.width - chat.width - attached.x, y: main.height - chat.height - attached.y }
  const aligned = {
    x: back.left < 0 ? 0 : back.right < 0 ? main.width - chat.width : attached.x,
    y: back.top < 0 ? 0 : back.bottom < 0 ? main.height - chat.height : attached.y,
  }
  const edges = { left: -chat.width, right: main.width, top: -chat.height, bottom: main.height }
  // How far the chat reaches past the main window. At a corner it does so along both axes, and the longer one decides.
  const past = {
    x: Math.max(main.width - attached.x - chat.width, attached.x) - main.width,
    y: Math.max(main.height - attached.y - chat.height, attached.y) - main.height,
  }
  const onSide = past.x >= past.y
  // At a corner the chat is a little past the edges, so a place along an edge takes the edge itself.
  const [nearX, farX] = attached.x + chat.width / 2 < main.width / 2 ? [edges.left, edges.right] : [edges.right, edges.left]
  const [nearY, farY] = attached.y + chat.height / 2 < main.height / 2 ? [edges.top, edges.bottom] : [edges.bottom, edges.top]
  const nearestFirst = (places: Point[]) => places.sort((a, b) => Math.hypot(a.x - attached.x, a.y - attached.y) - Math.hypot(b.x - attached.x, b.y - attached.y))
  const places = [
    attached,
    // The mirror image across the middle of the main window, along the axis that has no room.
    {
      x: back.left < 0 || back.right < 0 ? mirrored.x : attached.x,
      y: back.top < 0 || back.bottom < 0 ? mirrored.y : attached.y,
    },
    // The same edge, and then the edge across from it, in line with the main window.
    ...onSide
      ? [{ x: nearX, y: aligned.y }, { x: farX, y: aligned.y }]
      : [{ x: aligned.x, y: nearY }, { x: aligned.x, y: farY }],
    // The edges around the corner.
    ...onSide
      ? nearestFirst([edges.top, edges.bottom].map(y => ({ x: aligned.x, y })))
      : nearestFirst([edges.left, edges.right].map(x => ({ x, y: aligned.y }))),
  ]

  // The margin applies to the edge that a place moves toward, not to an edge where the user put the chat.
  const fitsWithMargin = (offset: Point, from: Point) => {
    const { left, top, right, bottom } = room(offset)
    return fits(offset)
      && (offset.x >= from.x || left >= returnMargin)
      && (offset.x <= from.x || right >= returnMargin)
      && (offset.y >= from.y || top >= returnMargin)
      && (offset.y <= from.y || bottom >= returnMargin)
  }
  const rank = places.findIndex(place => place.x === current.x && place.y === current.y)
  const better = places.slice(0, rank === -1 ? undefined : rank).find(place => fitsWithMargin(place, current))
  return better ?? (fits(current) ? current : places.find(fits))
}

/**
 * Rounds a window coordinate or size to what `BrowserWindow.setPosition` and
 * `setBounds` accept. They reject fractions and negative zero, and
 * `Math.round(-0.3)` is negative zero.
 *
 * @example
 * wholePixels(-0.3)
 * // => 0
 */
export function wholePixels(value: number) {
  // Adding 0 turns -0 into 0.
  return Math.round(value) + 0
}

/**
 * Bounds that keep the floating chat whole on one display, in whole pixels.
 *
 * The chat has no title bar: its edges and its drag handle are the only way
 * to move it back, so no part of it may leave the work area. The display that
 * would hold most of `bounds` takes the chat, which lets a drag carry it onto
 * another display. A chat larger than that work area shrinks to it.
 *
 * @example
 * keepChatOnDisplay({ x: 1800, y: 0, width: 380, height: 560 }, [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 25, width: 1920, height: 1055 } }])
 * // => { x: 1540, y: 25, width: 380, height: 560 }
 */
export function keepChatOnDisplay(bounds: Rectangle, displays: readonly DisplayArea[]): Rectangle {
  const display = findDominantDisplayArea(bounds, displays)
  const kept = display ? clampBoundsWithinRect(bounds, display.workArea) : bounds
  return { x: wholePixels(kept.x), y: wholePixels(kept.y), width: wholePixels(kept.width), height: wholePixels(kept.height) }
}
