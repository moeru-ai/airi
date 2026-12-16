import { TURN, TURN_EASING } from './use-chat-dock-turn'

/** The parts of the history that move by themselves: the messages, and the times between them. */
const ROW_SELECTOR = '.chat-message-item, .chat-time-separator'

interface Row {
  element: HTMLElement
  /** The part of the row that shows, such as the bubble. A row is as wide as the history. */
  face: HTMLElement
  /** Where the face was. */
  box: DOMRect
  /** The face as it was. Its text can wrap another way after the turn. */
  copy: HTMLElement
}

function faceOf(row: HTMLElement) {
  return row.querySelector<HTMLElement>('.chat-message-item-container') ?? row.querySelector<HTMLElement>('time') ?? row
}

/**
 * Takes the messages from one layout of the history to the next: when the message feed turns, or when the messages of the
 * user change their side.
 *
 * The history has its new layout at once, in one step: its width, the side of the messages of the user, and the lines of
 * the text. Before the first paint, each message goes back to where it was, and moves from there along the curve of the
 * turn. The bubble whose text wraps another way fades from its old form.
 */
export function useChatHistoryTurn(options: {
  /** The element that scrolls the messages. */
  history: () => HTMLElement | null
}) {
  let rows: Row[] = []
  let running: Animation[] = []

  /** Remembers where the messages are, and how they look. */
  function record() {
    const history = options.history()
    if (!history) {
      release()
      return
    }
    const view = history.getBoundingClientRect()
    // Messages that still move are read where they show.
    const recorded = [...history.querySelectorAll<HTMLElement>(ROW_SELECTOR)].flatMap((element) => {
      const face = faceOf(element)
      const box = face.getBoundingClientRect()
      if (box.bottom <= view.top || box.top >= view.bottom)
        return []
      const copy = face.cloneNode(true) as HTMLElement
      // The transitions of the bubble would run after each step of the turn.
      Object.assign(copy.style, { transition: 'none', position: 'absolute', margin: '0', width: `${box.width}px`, height: `${box.height}px` })
      copy.inert = true
      return [{ element, face, box, copy }]
    })
    release()
    rows = recorded
  }

  /**
   * Puts the messages back where they were, and starts their way to the new places. The history has its new layout. The
   * call must come before the first paint of that layout.
   */
  function play() {
    const places = rows.map(({ element, face }) => ({ face: face.getBoundingClientRect(), row: element.getBoundingClientRect() }))
    rows.forEach(({ element, face, box, copy }, index) => {
      const at = places[index]
      if (!element.isConnected)
        return
      const x = box.left - at.face.left
      const y = box.top - at.face.top
      // The messages rest on the composer, which CSS transitions move. An animation of the browser has their clock.
      if (Math.hypot(x, y) >= 1)
        running.push(element.animate({ translate: [`${x}px ${y}px`, '0px 0px'] }, { duration: TURN.duration, easing: TURN_EASING }))
      if (Math.abs(box.width - at.face.width) < 1 && Math.abs(box.height - at.face.height) < 1)
        return
      Object.assign(copy.style, { left: `${at.face.left - at.row.left}px`, top: `${at.face.top - at.row.top}px` })
      element.append(copy)
      // The new form is there before the old one goes, so the bubble never gets thinner.
      running.push(
        face.animate({ opacity: [0, 1] }, { duration: 90 }),
        copy.animate({ opacity: [1, 0] }, { duration: 150, delay: 70, fill: 'forwards' }),
      )
    })
  }

  function release() {
    running.forEach(animation => animation.cancel())
    running = []
    for (const { copy } of rows)
      copy.remove()
    rows = []
  }

  return { record, play, release }
}
