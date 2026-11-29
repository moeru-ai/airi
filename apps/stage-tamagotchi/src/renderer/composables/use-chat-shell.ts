import type { Box } from './use-chat-dock-turn'

import { animate } from 'animejs'
import { shallowRef } from 'vue'

import { TURN } from './use-chat-dock-turn'

/** The corner radius of the panel, and the width that the column and its gap take beside it. They match the page. */
const PANEL = { radius: 28, column: 64 }

/**
 * Moves the panel around the chat when the message feed turns on and off. The messages are the part that stays.
 *
 * The surface of the panel closes around the pill that carries the buttons, and opens out of it. Both move along the same
 * curve, so the pill stays inside the surface. The column rides on the edge of the surface, as it does when the chat
 * folds. The content slides into the room of the column.
 */
export function useChatShell(options: {
  /** The fill of the panel, in a layer of its own under the messages. */
  surface: () => HTMLElement | null
  column: () => HTMLElement | null
  /** The content of the panel. */
  content: () => HTMLElement | null
  columnOnRight: () => boolean
}) {
  /** Whether the surface and the column move, so the page keeps them while the feed shows. */
  const moving = shallowRef(false)

  function play(element: HTMLElement, from: Partial<CSSStyleDeclaration>, values: Parameters<typeof animate>[1]) {
    // The first frame of an animation comes after the next paint.
    Object.assign(element.style, from)
    return new Promise<void>((resolve) => {
      animate(element, { ...values, onComplete: () => resolve() })
    })
  }

  async function move(direction: 'away' | 'back', pill: Box) {
    const surface = options.surface()
    const column = options.column()
    const content = options.content()
    if (!surface || !content)
      return

    const box = surface.getBoundingClientRect()
    const origin = surface.offsetParent?.getBoundingClientRect()
    // The dock of the feed can reach past the panel, over the room of the column.
    const left = Math.max(pill.left - (box.left - (origin?.left ?? 0)), 0)
    const top = Math.max(pill.top - (box.top - (origin?.top ?? 0)), 0)
    const right = Math.max(box.width - (pill.left - (box.left - (origin?.left ?? 0))) - pill.width, 0)
    const bottom = Math.max(box.height - top - pill.height, 0)
    const away = direction === 'away'
    /** The two ends of a value, in the order of the direction. */
    const between = <T>(whole: T, gone: T): [T, T] => away ? [whole, gone] : [gone, whole]

    const clip = between(`inset(0px 0px 0px 0px round ${PANEL.radius}px)`, `inset(${top}px ${right}px ${bottom}px ${left}px round ${Math.min(pill.height, pill.width) / 2}px)`)
    const columnClip = between('inset(0px 0px 0px 0px)', `inset(${top}px 0px ${bottom}px 0px)`)
    const columnPlace = between('0px 0px', `${options.columnOnRight() ? -right : left}px 0px`)
    const contentLeft = between(`${PANEL.column}px`, '0px')
    const contentShift = between(options.columnOnRight() ? `translateX(${-PANEL.column}px)` : 'translateX(0px)', 'translateX(0px)')
    const opacity = between(1, 0)

    await Promise.all([
      play(surface, { clipPath: clip[0], opacity: String(opacity[0]) }, {
        clipPath: { from: clip[0], to: clip[1], ...TURN },
        opacity: { to: opacity[1], duration: away ? 220 : 120, delay: away ? 100 : 0, ease: 'linear' },
      }),
      column && play(column, { clipPath: columnClip[0], translate: columnPlace[0], opacity: String(opacity[0]) }, {
        clipPath: { from: columnClip[0], to: columnClip[1], ...TURN },
        translate: { from: columnPlace[0], to: columnPlace[1], ...TURN },
        // As in the fold, the column shows only for the part of the way that is near its place.
        opacity: { to: opacity[1], duration: away ? 100 : 180, delay: away ? 0 : 100, ease: 'linear' },
      }),
      play(content, { left: contentLeft[0], transform: contentShift[0] }, {
        left: { from: contentLeft[0], to: contentLeft[1], ...TURN },
        transform: { from: contentShift[0], to: contentShift[1], ...TURN },
      }),
    ])
  }

  return {
    moving,
    hold() {
      moving.value = true
    },
    move,
    /** Ends the move. The surface stays at the end of its way until here, so it does not show again before it hides. */
    release() {
      moving.value = false
      for (const element of [options.surface(), options.column(), options.content()]) {
        for (const property of ['clip-path', 'opacity', 'translate', 'left', 'transform'])
          element?.style.removeProperty(property)
      }
    },
  }
}
