import type { Point, Rectangle, Size } from 'electron'

import { clamp } from 'es-toolkit'

/**
 * Sizes of the magnet that holds the floating chat to the main window, in screen pixels.
 *
 * An attached chat touches the main window and covers nothing of it. A pull does not move the chat, so no gap opens
 * between the two windows, where neither window can draw. The frame of the main window shows the pull.
 */
export const chatMagnet = {
  /** The chat attaches within this distance of its place, and follows the hand without a pull up to it. */
  reach: 28,
  /** The frame of the main window shows within this distance. */
  sight: 64,
  /** The hand tears the chat off at this distance. */
  tear: 96,
  /** How far the frame of the main window goes back from a chat that is about to tear off. */
  peel: 24,
  /** How far the chat gives way to a hand that pushes it onto the main window, before it comes free. */
  give: 8,
} as const

/** How long a chat that the hand let go glides back to its place, in milliseconds. */
export const chatReleaseGlide = 110

/** The corner radius of the main window frame. It matches the resize border of the main window. */
export const mainFrameRadius = 16

/** The corner radius of the chat panel. */
export const chatPanelRadius = 28

/**
 * The column of the window buttons and the characters beside the chat panel, and the gap between them. Its islands
 * have round ends, so the radius is half the width.
 */
export const chatColumn = { width: 48, gap: 8, radius: 24 } as const

/** The column moves to the other side once the chat is this far past the middle of the main window. */
const columnTurn = 36

/** A place where the chat touches the main window. */
export interface ChatContact {
  /** The top left corner of the chat at this place. */
  x: number
  y: number
  /** The direction from the main window to the chat, with length 1. */
  normal: Point
  /** How far the chat is from this place. */
  distance: number
  /** Whether the chat covers more of the main window than it does at this place. */
  inside: boolean
}

/**
 * Finds the nearest place where the chat touches the main window and stays inside the work area.
 *
 * Both windows are rounded rectangles. The centers of all chats that touch the main window lie on one rounded
 * rectangle, so a chat slides along the edges and around the corners without a step. `undefined` means that the work
 * area has no such place.
 *
 * @example
 * nearestChatContact({ x: 400, y: 300, width: 520, height: 640 }, { x: 1000, y: 300, width: 450, height: 600 }, { x: 0, y: 0, width: 1920, height: 1080 })
 * // => { x: 480, y: 300, normal: { x: -1, y: 0 }, distance: 80, inside: false }
 */
export function nearestChatContact(chat: Rectangle, main: Rectangle, workArea: Rectangle): ChatContact | undefined {
  const radius = mainFrameRadius + chatPanelRadius
  // From here on, positions are chat centers, relative to the center of the main window.
  const halfWidth = (main.width + chat.width) / 2
  const halfHeight = (main.height + chat.height) / 2
  const straightX = halfWidth - radius
  const straightY = halfHeight - radius
  const origin = { x: main.x + main.width / 2, y: main.y + main.height / 2 }
  const center = { x: chat.x + chat.width / 2 - origin.x, y: chat.y + chat.height / 2 - origin.y }
  const left = workArea.x + chat.width / 2 - origin.x
  const right = workArea.x + workArea.width - chat.width / 2 - origin.x
  const top = workArea.y + chat.height / 2 - origin.y
  const bottom = workArea.y + workArea.height - chat.height / 2 - origin.y

  const places: { x: number, y: number, normal: Point }[] = []
  for (const sign of [-1, 1]) {
    const x = sign * halfWidth
    const minY = Math.max(-straightY, top)
    const maxY = Math.min(straightY, bottom)
    if (x >= left && x <= right && minY <= maxY)
      places.push({ x, y: clamp(center.y, minY, maxY), normal: { x: sign, y: 0 } })

    const y = sign * halfHeight
    const minX = Math.max(-straightX, left)
    const maxX = Math.min(straightX, right)
    if (y >= top && y <= bottom && minX <= maxX)
      places.push({ x: clamp(center.x, minX, maxX), y, normal: { x: 0, y: sign } })
  }
  for (const signX of [-1, 1]) {
    for (const signY of [-1, 1]) {
      const corner = { x: signX * straightX, y: signY * straightY }
      const away = { x: center.x - corner.x, y: center.y - corner.y }
      const length = Math.hypot(away.x, away.y)
      const offsets = length > 0 ? [{ x: away.x / length * radius, y: away.y / length * radius }] : []
      // A work area edge can cut the arc. The nearest place is then where they cross.
      for (const x of [left - corner.x, right - corner.x]) {
        if (Math.abs(x) <= radius)
          offsets.push({ x, y: signY * Math.sqrt(radius ** 2 - x ** 2) })
      }
      for (const y of [top - corner.y, bottom - corner.y]) {
        if (Math.abs(y) <= radius)
          offsets.push({ x: signX * Math.sqrt(radius ** 2 - y ** 2), y })
      }
      for (const offset of offsets) {
        const place = { x: corner.x + offset.x, y: corner.y + offset.y }
        const onArc = offset.x * signX >= 0 && offset.y * signY >= 0
        // The crossing with a work area edge can miss that edge by a rounding error.
        const inWorkArea = place.x >= left - 1e-6 && place.x <= right + 1e-6 && place.y >= top - 1e-6 && place.y <= bottom + 1e-6
        if (onArc && inWorkArea)
          places.push({ ...place, normal: { x: offset.x / radius, y: offset.y / radius } })
      }
    }
  }

  let nearest: ChatContact | undefined
  const insideX = Math.abs(center.x) - straightX
  const insideY = Math.abs(center.y) - straightY
  const inside = Math.hypot(Math.max(insideX, 0), Math.max(insideY, 0)) + Math.min(Math.max(insideX, insideY), 0) < radius
  for (const place of places) {
    const distance = Math.hypot(place.x - center.x, place.y - center.y)
    if (!nearest || distance < nearest.distance)
      nearest = { x: origin.x + place.x - chat.width / 2, y: origin.y + place.y - chat.height / 2, normal: place.normal, distance, inside }
  }
  return nearest
}

/**
 * How a hand at `contact.distance` pulls an attached chat.
 *
 * - `tension` is 0 while the hand is within reach, and 1 where the chat tears off.
 * - `pressure` is the same for a hand that pushes the chat onto the main window.
 * - `shift` is how far the chat moves along the normal. It stays where it is while the hand pulls, and gives way a little
 *   while the hand pushes it.
 */
export function pullOnChat(contact: ChatContact): { tension: number, pressure: number, shift: number, torn: boolean } {
  const tension = clamp((contact.distance - chatMagnet.reach) / (chatMagnet.tear - chatMagnet.reach), 0, 1)
  const pressure = contact.inside ? tension : 0
  return { tension: contact.inside ? 0 : tension, pressure, shift: giveOf(pressure), torn: contact.distance > chatMagnet.tear }
}

/** How far a push moves the chat along the normal. It is negative, because the chat goes onto the main window. */
export function giveOf(pressure: number): number {
  return -chatMagnet.give * (1 - (1 - pressure) ** 2)
}

/**
 * The side of the character that the chat is on. The column of the chat is on the far side of the panel. Near the
 * middle the current side stays, so the column does not move back and forth.
 */
export function chatSideOf(chat: Rectangle, main: Rectangle, current: 'left' | 'right'): 'left' | 'right' {
  const offset = chat.x + chat.width / 2 - main.x - main.width / 2
  if (Math.abs(offset) <= columnTurn)
    return current
  return offset < 0 ? 'left' : 'right'
}

/** The rectangle of the chat panel in the chat window. */
export function chatPanelOf(chat: Rectangle, side: 'left' | 'right'): Rectangle {
  const column = chatColumn.width + chatColumn.gap
  return { ...chat, x: side === 'left' ? chat.x + column : chat.x, width: chat.width - column }
}

/** The rectangle of the column in the chat window. */
export function chatColumnOf(chat: Rectangle, side: 'left' | 'right'): Rectangle {
  return { ...chat, x: side === 'left' ? chat.x : chat.x + chat.width - chatColumn.width, width: chatColumn.width }
}

/** A rounded rectangle whose outline is read by its length, clockwise from the start of the top edge. */
export class RoundedOutline {
  readonly length: number
  private readonly rect: Rectangle
  private readonly radius: number
  private readonly edgeX: number
  private readonly edgeY: number
  private readonly arc: number

  constructor(rect: Rectangle, radius: number) {
    this.rect = rect
    this.radius = radius
    this.edgeX = Math.max(rect.width - radius * 2, 0)
    this.edgeY = Math.max(rect.height - radius * 2, 0)
    this.arc = radius * Math.PI / 2
    this.length = 2 * (this.edgeX + this.edgeY) + 4 * this.arc
  }

  /** The point at a length along the outline, and the normal that points out of the rectangle there. */
  at(position: number): { point: Point, normal: Point, tangent: Point } {
    const { rect, radius, edgeX, edgeY, arc } = this
    let rest = ((position % this.length) + this.length) % this.length
    // Each quarter is an edge and the corner after it. `angle` is the direction of the normal of its edge.
    const quarters = [
      { edge: edgeX, start: { x: rect.x + radius, y: rect.y }, angle: -Math.PI / 2 },
      { edge: edgeY, start: { x: rect.x + rect.width, y: rect.y + radius }, angle: 0 },
      { edge: edgeX, start: { x: rect.x + rect.width - radius, y: rect.y + rect.height }, angle: Math.PI / 2 },
      { edge: edgeY, start: { x: rect.x, y: rect.y + rect.height - radius }, angle: Math.PI },
    ]
    for (const { edge, start, angle } of quarters) {
      const normal = { x: Math.cos(angle), y: Math.sin(angle) }
      const tangent = { x: -normal.y, y: normal.x }
      if (rest <= edge)
        return { point: { x: start.x + tangent.x * rest, y: start.y + tangent.y * rest }, normal, tangent }
      rest -= edge
      if (rest <= arc) {
        const turn = angle + rest / radius
        const turned = { x: Math.cos(turn), y: Math.sin(turn) }
        const center = { x: start.x + tangent.x * edge - normal.x * radius, y: start.y + tangent.y * edge - normal.y * radius }
        return { point: { x: center.x + turned.x * radius, y: center.y + turned.y * radius }, normal: turned, tangent: { x: -turned.y, y: turned.x } }
      }
      rest -= arc
    }
    return this.at(0)
  }

  /** The length along the outline where a point is nearest to it. */
  project(point: Point): number {
    const { rect, radius, edgeX, edgeY, arc } = this
    const x = clamp(point.x, rect.x + radius, rect.x + radius + edgeX)
    const y = clamp(point.y, rect.y + radius, rect.y + radius + edgeY)
    const away = { x: point.x - x, y: point.y - y }
    const right = edgeX + arc
    const bottom = right + edgeY + arc
    const left = bottom + edgeX + arc
    if (away.x !== 0 && away.y !== 0) {
      const turn = Math.atan2(away.y, away.x)
      if (away.x > 0)
        return away.y < 0 ? edgeX + (turn + Math.PI / 2) * radius : right + edgeY + turn * radius
      return away.y > 0 ? bottom + edgeX + (turn - Math.PI / 2) * radius : left + edgeY + (turn + Math.PI) * radius
    }
    // Inside the rectangle, the nearest edge decides.
    const gaps = [
      { gap: point.y - rect.y, position: x - rect.x - radius },
      { gap: rect.x + rect.width - point.x, position: right + y - rect.y - radius },
      { gap: rect.y + rect.height - point.y, position: bottom + rect.x + radius + edgeX - x },
      { gap: point.x - rect.x, position: left + rect.y + radius + edgeY - y },
    ]
    return gaps.reduce((nearest, edge) => edge.gap < nearest.gap ? edge : nearest).position
  }

  /** The path commands from the start of a stretch, where the pen already is, to its end. */
  trace(from: number, to: number): string {
    const { radius, edgeX, edgeY, arc } = this
    const total = to - from
    const stops: { position: number, arc: boolean }[] = []
    let position = 0
    for (let turn = Math.floor(from / this.length); position <= to; turn++) {
      position = turn * this.length
      for (const edge of [edgeX, edgeY, edgeX, edgeY]) {
        stops.push({ position: position + edge, arc: false })
        stops.push({ position: position + edge + arc, arc: true })
        position += edge + arc
      }
    }
    const commands: string[] = []
    for (const stop of stops) {
      if (stop.position <= from)
        continue
      const end = Math.min(stop.position, from + total)
      const { point } = this.at(end)
      commands.push(stop.arc ? `A${radius} ${radius} 0 0 1 ${pathPoint(point)}` : `L${pathPoint(point)}`)
      if (stop.position >= from + total)
        break
    }
    return commands.join('')
  }

  /** The whole outline as a closed path. */
  path(): string {
    return `M${pathPoint(this.at(0).point)}${this.trace(0, this.length)}Z`
  }
}

/** A place outside a rounded outline: the length along the outline, and how far out from it. */
export interface PlaceAround {
  position: number
  distance: number
}

/** The place of `point` around `outline`. */
export function placeAround(outline: RoundedOutline, point: Point): PlaceAround {
  const position = outline.project(point)
  const { point: on, normal } = outline.at(position)
  return { position, distance: (point.x - on.x) * normal.x + (point.y - on.y) * normal.y }
}

/**
 * The place `progress` of the way from `from` to `to` around `outline`, the short way, and the normal of the outline
 * there. The distance from the outline changes on the way too, so the way ends at `to`.
 */
export function aroundOutline(outline: RoundedOutline, from: PlaceAround, to: PlaceAround, progress: number): { point: Point, normal: Point } {
  const half = outline.length / 2
  const way = ((to.position - from.position + half) % outline.length + outline.length) % outline.length - half
  const { point, normal } = outline.at(from.position + way * progress)
  return { point: moved(point, normal, from.distance + (to.distance - from.distance) * progress), normal }
}

/** A point as path commands write it. */
function pathPoint(point: Point) {
  return `${point.x.toFixed(2)} ${point.y.toFixed(2)}`
}

function moved(point: Point, direction: Point, distance: number): Point {
  return { x: point.x + direction.x * distance, y: point.y + direction.y * distance }
}

/** The part of the chat that touches the main window, and the stretch where the two run side by side. */
export interface ChatSeam {
  /** The middle of the stretch, on the edge of the chat panel. */
  middle: Point
  /** Half the length of the stretch. A corner touches in a point. */
  half: number
  normal: Point
  /** The chat panel, relative to the main window. */
  panel: Rectangle
}

/** Finds where the chat panel touches the main window. The rectangles are relative to the main window. */
export function chatSeamOf(main: Size, chat: Rectangle, panel: Rectangle): ChatSeam {
  const everywhere = { x: -1e6, y: -1e6, width: 2e6, height: 2e6 }
  const normal = nearestChatContact(chat, { x: 0, y: 0, ...main }, everywhere)?.normal ?? { x: -1, y: 0 }
  // The range where both edges are straight, along one axis.
  const range = (mainLength: number, start: number, length: number) => {
    const from = Math.max(mainFrameRadius, start + chatPanelRadius)
    const to = Math.min(mainLength - mainFrameRadius, start + length - chatPanelRadius)
    return { middle: (from + to) / 2, half: Math.max((to - from) / 2, 0) }
  }
  if (normal.y === 0) {
    const { middle, half } = range(main.height, panel.y, panel.height)
    return { middle: { x: normal.x < 0 ? panel.x + panel.width : panel.x, y: middle }, half, normal, panel }
  }
  if (normal.x === 0) {
    const { middle, half } = range(main.width, panel.x, panel.width)
    return { middle: { x: middle, y: normal.y < 0 ? panel.y + panel.height : panel.y }, half, normal, panel }
  }
  // At a corner, the panel touches at the point of its arc that faces the main window.
  const corner = {
    x: normal.x < 0 ? panel.x + panel.width - chatPanelRadius : panel.x + chatPanelRadius,
    y: normal.y < 0 ? panel.y + panel.height - chatPanelRadius : panel.y + chatPanelRadius,
  }
  return { middle: moved(corner, normal, -chatPanelRadius), half: 0, normal, panel }
}

/** How far a pull takes the frame back, from 0 to 1. It starts fast, as a string that the hand stretches. */
export function frameStrain(tension: number, link: number): number {
  return (1 - (1 - tension) ** 2) * link
}

/** The radius of the island that the lock is on. */
export const lockRadius = 13

/** How far the middle of the lock is inside the edge of the main window, at rest and where the chat tears off. */
const lockInset = { rest: lockRadius + 7, pulled: lockRadius + 31 }

/**
 * Where the lock between the chat and the main window is, and the direction from it to the chat. A pull takes it back
 * with the frame, behind the neck, so the line never runs over it.
 *
 * A chat that lies on the main window covers its edge, as far as `seam` tells. The lock then stands ahead of the chat,
 * as far as it stands from the edge at rest, so it shows and comes with the chat. A push that carried the chat on past
 * `seam` takes the lock `pushed` further.
 */
export function chatLockAt(main: Size, seam: ChatSeam, strain: number, pushed = 0): { point: Point, normal: Point } {
  const body = new RoundedOutline({ x: 0, y: 0, ...main }, mainFrameRadius)
  // The edge that the chat faces, as seen from far out along the normal. A chat that lies on the main window can be
  // nearer to another edge.
  const { point, normal } = body.at(body.project(moved(seam.middle, seam.normal, main.width + main.height)))
  const covered = Math.max((point.x - seam.middle.x) * normal.x + (point.y - seam.middle.y) * normal.y, 0)
  const inset = Math.max(lockInset.rest + (lockInset.pulled - lockInset.rest) * strain, covered + lockInset.rest) + pushed
  return { point: moved(point, normal, -inset), normal }
}

/** How far a chat that a push tore off went onto the main window past `seam`, the place where it tore off. */
export function chatPushTravel(seam: ChatSeam, panel: Rectangle): number {
  const centerOf = (rect: Rectangle) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 })
  const now = centerOf(panel)
  const then = centerOf(seam.panel)
  return Math.max((then.x - now.x) * seam.normal.x + (then.y - now.y) * seam.normal.y, 0)
}

/** The line width of the frame. It matches the resize border of the windows. */
export const frameLine = 4

/** A quarter circle as a cubic curve. */
const quarter = 0.5523

/**
 * The frame of the main window as one path.
 *
 * An attached chat opens the frame where the two touch, so the line runs into the edge of the chat. `link` opens it from
 * the middle while it rises from 0 to 1. A pull takes the frame back from the chat, from both ends of the seam to a neck
 * in its middle. A push takes it back as well, and the frame stays open, so it bends around the chat. After a tear,
 * `attached` is `false`, and the neck goes back into the frame while `link` falls to 0.
 *
 * The path stays inside the main window. `seam` is relative to the main window.
 */
export function mainFramePath(main: Size, seam: ChatSeam, options: { attached: boolean, tension: number, pressure?: number, link: number }): string {
  const { middle, normal, half: seamHalf } = seam
  const inset = frameLine / 2
  const back = chatMagnet.peel * frameStrain(Math.max(options.tension, options.pressure ?? 0), options.link)
  const [left, top, right, bottom] = [-normal.x, -normal.y, normal.x, normal.y].map(share => inset + back * Math.max(share, 0))
  const body = new RoundedOutline({ x: left, y: top, width: main.width - left - right, height: main.height - top - bottom }, mainFrameRadius - inset)
  if (options.attached ? options.link <= 0 : back < 0.5)
    return body.path()

  const start = body.project(middle)
  const { point: facing, normal: outward } = body.at(start)
  if (!options.attached) {
    // The neck that the tear left goes back into the frame.
    const reach = 40
    const from = body.at(start - reach)
    const to = body.at(start + reach)
    const tip = moved(facing, outward, back)
    const aside = { x: -outward.y, y: outward.x }
    return [
      `M${pathPoint(from.point)}`,
      `C${pathPoint(moved(from.point, from.tangent, reach * 0.6))} ${pathPoint(moved(tip, aside, -reach * 0.3))} ${pathPoint(tip)}`,
      `C${pathPoint(moved(tip, aside, reach * 0.3))} ${pathPoint(moved(to.point, to.tangent, -reach * 0.6))} ${pathPoint(to.point)}`,
      body.trace(start + reach, start - reach + body.length),
    ].join('')
  }

  // The line ends this far under the chat, so it slides under the edge of the chat and shows no end.
  const hidden = 3
  const gap = (middle.x - facing.x) * outward.x + (middle.y - facing.y) * outward.y + hidden
  // A chat that gives way covers the edge where the two touch.
  if (gap <= 0)
    return body.path()

  const narrow = 8
  const widest = Math.max(seamHalf, narrow)
  const half = (widest + (narrow - widest) * options.tension ** 0.85) * options.link
  const spread = Math.min(gap * 2.2, 60)
  const flare = Math.min(gap * 0.55, 14)
  const waist = gap * 0.58
  // The outline of the chat runs against the outline of the main window where the two face each other.
  const chat = new RoundedOutline(seam.panel, chatPanelRadius)
  const chatStart = chat.project(middle)
  const ends = ([-1, 1] as const).map((direction) => {
    const far = body.at(start + direction * (half + spread))
    const near = body.at(start + direction * half)
    const edge = chat.at(chatStart - direction * (half + flare))
    return { direction, far, near, edge, neck: moved(near.point, near.normal, waist), tip: moved(edge.point, edge.normal, -hidden) }
  })
  const [first, last] = ends
  const intoNeck = (end: typeof first) => ({
    far: moved(end.far.point, end.far.tangent, -end.direction * quarter * spread),
    body: moved(end.neck, end.near.normal, -quarter * waist),
    chat: moved(end.neck, end.near.normal, quarter * (gap - waist)),
    tip: moved(end.tip, end.edge.tangent, end.direction * quarter * flare),
  })
  const firstHandles = intoNeck(first)
  const lastHandles = intoNeck(last)
  return [
    `M${pathPoint(last.tip)}`,
    `C${pathPoint(lastHandles.tip)} ${pathPoint(lastHandles.chat)} ${pathPoint(last.neck)}`,
    `C${pathPoint(lastHandles.body)} ${pathPoint(lastHandles.far)} ${pathPoint(last.far.point)}`,
    body.trace(start + half + spread, start - half - spread + body.length),
    `C${pathPoint(firstHandles.far)} ${pathPoint(firstHandles.body)} ${pathPoint(first.neck)}`,
    `C${pathPoint(firstHandles.chat)} ${pathPoint(firstHandles.tip)} ${pathPoint(first.tip)}`,
  ].join('')
}
