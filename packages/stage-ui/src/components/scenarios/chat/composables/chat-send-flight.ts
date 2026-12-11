import { shallowRef } from 'vue'

import { SETTLE_TIMING } from './settle-spring'
import { MOVE_TIMING } from './use-list-reorder-motion'

/** Above the composer and every other layer of the chat window. */
const FLIGHT_LAYER = '2147483647'

/** A message that left the composer and that the history does not have yet. */
export interface ChatSendFlightMessage {
  text: string
  /** When the message left the composer, in milliseconds since the epoch. */
  sentAt: number
}

interface FlightSource {
  /** Where the first line of the text started on the screen. */
  x: number
  y: number
  color: string
  fontWeight: string
}

interface Flight {
  clone: HTMLElement
  container: HTMLElement
  bubble: HTMLElement
  /** Where the text starts inside the bubble. */
  textOffset: { x: number, y: number }
  frame: number
}

function translateOf(element: Element) {
  const [x = '0', y = '0'] = getComputedStyle(element).translate.split(' ')
  return { x: Number.parseFloat(x) || 0, y: Number.parseFloat(y) || 0 }
}

/**
 * Carries the text of a sent message from the composer into its bubble in the history.
 *
 * The history shows the message at once, before the chat stores it, so the history makes room in the frame of the
 * send. A copy of the bubble then leaves the composer above every layer: the bubble opens around the text, and the
 * text turns from the look of the composer into the look of the bubble. The copy leaves from rest, settles in the time
 * of the list move, and lands on the bubble when the history settles. Each frame shows one copy of the text: the
 * composer is empty, and the bubble in the history stays hidden until the copy lands on it.
 */
export class ChatSendFlight {
  /** The message that the history shows until the chat stores it. */
  readonly message = shallowRef<ChatSendFlightMessage>()
  /** Whether a text leaves the composer now. The composer hides its placeholder until the text is gone. */
  readonly flying = shallowRef(false)

  private source?: FlightSource
  private flight?: Flight

  /** Takes the text that the composer field shows, in the frame of the send and before the field clears. */
  launch(input: HTMLTextAreaElement, text: string) {
    this.cancel()
    const view = input.ownerDocument.defaultView
    if (!view || view.matchMedia('(prefers-reduced-motion: reduce)').matches || !text.trim())
      return

    const style = view.getComputedStyle(input)
    const rect = input.getBoundingClientRect()
    this.source = {
      x: rect.left + input.clientLeft + Number.parseFloat(style.paddingLeft),
      y: rect.top + input.clientTop + Number.parseFloat(style.paddingTop) - input.scrollTop,
      color: style.color,
      fontWeight: style.fontWeight,
    }
    this.message.value = { text, sentAt: Date.now() }
    this.flying.value = true
  }

  /**
   * Starts the flight into the last bubble of the owner in a history. Call it in the frame where the bubble arrives,
   * after the history has its new place and its rise has started.
   */
  land(container: HTMLElement) {
    const source = this.source
    if (!source || this.flight)
      return
    const bubble = this.findBubble(container)
    const view = container.ownerDocument.defaultView
    if (!bubble || !view)
      return
    this.source = undefined

    const style = view.getComputedStyle(bubble)
    const rect = bubble.getBoundingClientRect()
    const textRect = bubble.querySelector('.markdown-content')?.getBoundingClientRect()
    const textOffset = {
      x: (textRect?.left ?? rect.left + Number.parseFloat(style.paddingLeft)) - rect.left,
      y: (textRect?.top ?? rect.top + Number.parseFloat(style.paddingTop)) - rect.top,
    }
    const rest = this.restOf(container, bubble)
    // A text of one line keeps one line while its weight changes on the way. A longer text takes the lines of the
    // bubble when the bubble takes it over, as the composer wraps it at another width.
    const oneLine = !!textRect && textRect.height < Number.parseFloat(style.lineHeight) * 1.5

    // The copy leaves the row, so it takes the text styles that the row gave it.
    const clone = bubble.cloneNode(true) as HTMLElement
    clone.setAttribute('aria-hidden', 'true')
    Object.assign(clone.style, {
      position: 'fixed',
      left: `${rest.x}px`,
      top: `${rest.y}px`,
      width: oneLine ? 'auto' : `${rect.width}px`,
      height: oneLine ? 'auto' : `${rect.height}px`,
      whiteSpace: oneLine ? 'nowrap' : '',
      margin: '0',
      boxSizing: 'border-box',
      pointerEvents: 'none',
      zIndex: FLIGHT_LAYER,
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      letterSpacing: style.letterSpacing,
    })
    bubble.style.visibility = 'hidden'
    container.ownerDocument.body.append(clone)

    // The copy leaves the composer from rest and settles where the bubble rests, in the time of the rise that moves the
    // bubble there, from the same frame. Both run off the main thread, so they stay together through a busy frame.
    clone.animate({
      translate: [`${source.x - rest.x - textOffset.x}px ${source.y - rest.y - textOffset.y}px`, '0 0'],
    }, SETTLE_TIMING)
    // The bubble opens from the box of its text, and the text turns into the look of the bubble on linear time.
    clone.animate({
      clipPath: [
        `inset(${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft} round 0px)`,
        `inset(0 round ${style.borderRadius})`,
      ],
    }, SETTLE_TIMING)
    clone.animate({
      color: [source.color, style.color],
      ...oneLine && { fontWeight: [source.fontWeight, style.fontWeight] },
    }, { duration: MOVE_TIMING.duration, easing: 'linear' })

    const flight: Flight = { clone, container, bubble, textOffset, frame: 0 }
    // The bubble takes over in the frame where the copy and the rise have both come to rest, before that frame paints.
    const follow = () => {
      this.track()
      const content = container.firstElementChild
      if (clone.getAnimations().length === 0 && (!content || Math.abs(translateOf(content).y) < 0.5)) {
        this.end(flight)
        return
      }
      flight.frame = view.requestAnimationFrame(follow)
    }
    flight.frame = view.requestAnimationFrame(follow)
    this.flight = flight
  }

  /**
   * Keeps the copy over the place where the bubble rests, which a reply that grows moves up. The history can also put
   * the stored message in place of the message that it showed first, so the bubble is found again when it leaves.
   */
  track() {
    const flight = this.flight
    if (!flight)
      return
    if (!flight.bubble.isConnected) {
      const bubble = this.findBubble(flight.container)
      if (!bubble)
        return
      bubble.style.visibility = 'hidden'
      flight.bubble = bubble
    }
    const rest = this.restOf(flight.container, flight.bubble)
    flight.clone.style.left = `${rest.x}px`
    flight.clone.style.top = `${rest.y}px`
  }

  /**
   * Follows a new rise of the history by `distance` pixels. The place where the bubble rests moves up at once, and the
   * copy takes that rise on top of its own move, so it moves with the messages and never jumps.
   */
  shift(distance: number) {
    this.flight?.clone.animate({ translate: [`0px ${distance}px`, '0px 0px'] }, { ...MOVE_TIMING, composite: 'add' })
  }

  /** The history has the stored message now, so the message that showed first goes. */
  settle() {
    this.message.value = undefined
  }

  /** Drops the text that waits or flies, for example after a send that failed and gave the text back to the composer. */
  cancel() {
    this.source = undefined
    this.message.value = undefined
    if (this.flight)
      this.end(this.flight)
    this.flying.value = false
  }

  private end(flight: Flight) {
    if (this.flight === flight)
      this.flight = undefined
    flight.container.ownerDocument.defaultView?.cancelAnimationFrame(flight.frame)
    flight.bubble.style.visibility = ''
    flight.clone.remove()
    this.flying.value = false
  }

  private findBubble(container: HTMLElement) {
    const rows = container.querySelectorAll('[data-chat-message-role="user"]')
    return rows.item(rows.length - 1)?.querySelector<HTMLElement>('.chat-message-item-container') ?? undefined
  }

  /** Where the bubble is when the rise of the history ends. */
  private restOf(container: HTMLElement, bubble: HTMLElement) {
    const rect = bubble.getBoundingClientRect()
    const content = container.firstElementChild
    const rise = content ? translateOf(content) : { x: 0, y: 0 }
    return { x: rect.left - rise.x, y: rect.top - rise.y }
  }
}
