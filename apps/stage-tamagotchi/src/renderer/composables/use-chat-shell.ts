import type { Box } from './use-chat-dock-turn'

import { isChatHistoryAtTail } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useEventListener, useRafFn, useResizeObserver } from '@vueuse/core'
import { animate } from 'animejs'
import { shallowRef } from 'vue'

import { chatColumn, chatPanelRadius } from '../../shared/utils/electron/chat-magnet'
import { TURN } from './use-chat-dock-turn'
import { useChatHistoryTurn } from './use-chat-history-turn'

/** The width that the column and its gap take beside the panel. */
const COLUMN_ROOM = chatColumn.width + chatColumn.gap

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
  /** The element that scrolls the messages. */
  history: () => HTMLElement | null
  /** The layer of the composer, which takes room at the end of the history. */
  composer: () => HTMLElement | null
}) {
  /** Whether the surface and the column move, so the page keeps them while the feed shows. */
  const moving = shallowRef(false)

  /** The width that the content ends with. The history has its layout from the start of the move. */
  const settledWidth = shallowRef<number>()
  const historyTurn = useChatHistoryTurn({ history: options.history })
  let turnPending = false

  // The messages wrap anew. The history goes back to its newest message only later, which shows as a jump. Here each frame
  // takes it there. Its own scroll ends its top padding away from the end.
  let followsTail = false
  let fromEnd = 0
  const distanceToEnd = (history: HTMLElement) => history.scrollHeight - history.clientHeight - history.scrollTop
  function scrollToEnd() {
    const history = options.history()
    if (history && followsTail)
      history.scrollTop += distanceToEnd(history) - fromEnd
  }
  // A reader who scrolls during the move takes the history over.
  const stopFollowing = () => followsTail = false
  useEventListener(options.history, ['wheel', 'touchmove', 'keydown'], stopFollowing, { passive: true })
  // The scrollbar is beside the element that scrolls, and a drag of it has none of these events.
  useEventListener(() => options.history()?.parentElement, 'pointerdown', stopFollowing, { passive: true })
  const { pause: pauseFrames, resume: resumeFrames } = useRafFn(scrollToEnd, { immediate: false })
  // A change of the size reaches the history in the frame of that change, before it paints. This observer is younger than
  // those of the virtualizer, so the rows are in their new places.
  const resizing = shallowRef<HTMLElement[]>([])
  useResizeObserver(resizing, () => {
    scrollToEnd()
    if (turnPending)
      historyTurn.play()
    turnPending = false
  })

  function play(element: HTMLElement, values: Parameters<typeof animate>[1]) {
    return new Promise<void>((resolve) => {
      animate(element, { ...values, onComplete: () => resolve() })
    })
  }

  async function move(direction: 'away' | 'back', pill: Box, ready: Promise<void>) {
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

    const clip = between(`inset(0px 0px 0px 0px round ${chatPanelRadius}px)`, `inset(${top}px ${right}px ${bottom}px ${left}px round ${Math.min(pill.height, pill.width) / 2}px)`)
    const columnClip = between('inset(0px 0px 0px 0px)', `inset(${top}px 0px ${bottom}px 0px)`)
    const columnPlace = between('0px 0px', `${options.columnOnRight() ? -right : left}px 0px`)
    const contentLeft = between(`${COLUMN_ROOM}px`, '0px')
    const contentShift = between(options.columnOnRight() ? `translateX(${-COLUMN_ROOM}px)` : 'translateX(0px)', 'translateX(0px)')
    const opacity = between(1, 0)

    Object.assign(surface.style, { clipPath: clip[0], opacity: String(opacity[0]) })
    if (column)
      Object.assign(column.style, { clipPath: columnClip[0], translate: columnPlace[0], opacity: String(opacity[0]) })
    Object.assign(content.style, { left: contentLeft[0], transform: contentShift[0] })
    await ready
    await Promise.all([
      play(surface, {
        clipPath: { from: clip[0], to: clip[1], ...TURN },
        opacity: { to: opacity[1], duration: away ? 220 : 120, delay: away ? 100 : 0, ease: 'linear' },
      }),
      column && play(column, {
        clipPath: { from: columnClip[0], to: columnClip[1], ...TURN },
        translate: { from: columnPlace[0], to: columnPlace[1], ...TURN },
        // As in the fold, the column shows only for the part of the way that is near its place.
        opacity: { to: opacity[1], duration: away ? 100 : 180, delay: away ? 0 : 100, ease: 'linear' },
      }),
      play(content, {
        left: { from: contentLeft[0], to: contentLeft[1], ...TURN },
        transform: { from: contentShift[0], to: contentShift[1], ...TURN },
      }),
    ])
  }

  /** The box inside the history that its width comes from. */
  const bodyOf = (history: HTMLElement | null) => history?.firstElementChild instanceof HTMLElement ? history.firstElementChild : undefined

  return {
    moving,
    settledWidth,
    hold(feed: boolean) {
      moving.value = true
      const history = options.history()
      const content = options.content()
      const body = bodyOf(history)
      if (!history || !content || !body)
        return
      historyTurn.record()
      turnPending = true
      const growth = feed ? COLUMN_ROOM : -COLUMN_ROOM
      settledWidth.value = content.offsetWidth + growth
      body.style.width = `${body.offsetWidth + growth}px`
      resizing.value = [history, options.composer()].filter(element => element !== null)
      // A reader who scrolled up keeps the place.
      followsTail = isChatHistoryAtTail(history)
      if (!followsTail)
        return
      fromEnd = Number.parseFloat(getComputedStyle(history).paddingTop)
      resumeFrames()
    },
    move,
    /** Ends the move. The surface stays at the end of its way until here, so it does not show again before it hides. */
    release() {
      moving.value = false
      resizing.value = []
      turnPending = false
      followsTail = false
      pauseFrames()
      historyTurn.release()
      settledWidth.value = undefined
      bodyOf(options.history())?.style.removeProperty('width')
      for (const element of [options.surface(), options.column(), options.content()]) {
        for (const property of ['clip-path', 'opacity', 'translate', 'left', 'transform'])
          element?.style.removeProperty(property)
      }
    },
  }
}
