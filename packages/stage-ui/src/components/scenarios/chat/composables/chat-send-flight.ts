import { shallowRef } from 'vue'

import { REST_DISTANCE, SETTLE_TIMING } from './settle-spring'
import { MOVE_TIMING } from './use-list-reorder-motion'

/** A message that left the composer, which the history shows until the chat stores it. */
export interface ChatSendFlightMessage {
  /** The id that the chat stores the message with, from `ChatSendPayload.messageId`. */
  id: string
  text: string
  replyToMessageId?: string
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
  /** How far the rise of the history holds its content below its place now. */
  riseOffset: () => number
  frame: number
}

/**
 * Carries the text of a sent message from the composer into its bubble in the history.
 *
 * The history shows the message at once, with the id that the chat stores it with, so the history makes room in the
 * frame of the send and the stored message takes over the same row. A copy of the bubble then leaves the composer on
 * the flight layer, above the composer: the bubble opens around the text, and the text turns from the look of the
 * composer into the look of the bubble. The copy leaves from rest, settles in the time of the list move, and lands on
 * the bubble when the history settles. Each frame shows one copy of the text: the composer is empty, and the bubble in
 * the history stays hidden until the copy lands on it.
 */
export class ChatSendFlight {
  /** The message that the history shows until the chat stores it. */
  readonly message = shallowRef<ChatSendFlightMessage>()
  /** Whether a text leaves the composer now. The composer hides its placeholder until the text is gone. */
  readonly flying = shallowRef(false)

  private source?: FlightSource
  private flight?: Flight

  /** @param layer The layer above the composer that holds the flying copy. */
  constructor(private readonly layer: () => HTMLElement | null | undefined) {}

  /**
   * Shows a sent message in the history at once. With the composer field, in the frame of the send and before the
   * field clears, the text of the message also flies from the field into its bubble.
   */
  launch(message: Omit<ChatSendFlightMessage, 'sentAt'>, input?: HTMLTextAreaElement) {
    this.cancel()
    this.message.value = { ...message, sentAt: Date.now() }
    const view = input?.ownerDocument.defaultView
    if (!input || !view || view.matchMedia('(prefers-reduced-motion: reduce)').matches || !message.text.trim())
      return

    const style = view.getComputedStyle(input)
    const rect = input.getBoundingClientRect()
    this.source = {
      x: rect.left + input.clientLeft + Number.parseFloat(style.paddingLeft),
      y: rect.top + input.clientTop + Number.parseFloat(style.paddingTop) - input.scrollTop,
      color: style.color,
      fontWeight: style.fontWeight,
    }
    this.flying.value = true
  }

  /**
   * Starts the flight into the bubble of the sent message. Call it in the frame where the bubble arrives, after the
   * history has its new place and its rise has started.
   */
  land(container: HTMLElement, riseOffset: () => number) {
    const source = this.source
    const layer = this.layer()
    const bubble = this.findBubble(container)
    const view = container.ownerDocument.defaultView
    if (!source || this.flight || !layer || !bubble || !view)
      return
    this.source = undefined

    const style = view.getComputedStyle(bubble)
    const rect = bubble.getBoundingClientRect()
    const textRect = bubble.querySelector('.markdown-content')?.getBoundingClientRect()
    const textOffset = {
      x: (textRect?.left ?? rect.left + Number.parseFloat(style.paddingLeft)) - rect.left,
      y: (textRect?.top ?? rect.top + Number.parseFloat(style.paddingTop)) - rect.top,
    }
    const rest = { x: rect.left, y: rect.top - riseOffset() }
    // A text of one line keeps one line while its weight changes on the way. A longer text takes the lines of the
    // bubble when the bubble takes it over, as the composer wraps it at another width.
    const oneLine = !!textRect && Math.round(textRect.height / Number.parseFloat(style.lineHeight)) === 1

    // The copy leaves the row, so it takes the text styles that the row gave it.
    const clone = bubble.cloneNode(true) as HTMLElement
    clone.setAttribute('aria-hidden', 'true')
    Object.assign(clone.style, {
      position: 'absolute',
      width: oneLine ? 'auto' : `${rect.width}px`,
      height: oneLine ? 'auto' : `${rect.height}px`,
      whiteSpace: oneLine ? 'nowrap' : '',
      margin: '0',
      boxSizing: 'border-box',
      pointerEvents: 'none',
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      letterSpacing: style.letterSpacing,
    })
    this.place(clone, layer, rest)
    bubble.style.visibility = 'hidden'
    layer.append(clone)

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

    const flight: Flight = { clone, container, bubble, riseOffset, frame: 0 }
    // The bubble takes over in the frame where the copy and the rise have both come to rest, before that frame paints.
    const follow = () => {
      this.track()
      if (clone.getAnimations().length === 0 && Math.abs(riseOffset()) < REST_DISTANCE) {
        this.end(flight)
        return
      }
      flight.frame = view.requestAnimationFrame(follow)
    }
    flight.frame = view.requestAnimationFrame(follow)
    this.flight = flight
  }

  /**
   * Keeps the copy over the place where the bubble rests, which a reply that grows moves up. The bubble is found again
   * when the history renders its row anew.
   */
  track() {
    const flight = this.flight
    const layer = this.layer()
    if (!flight || !layer)
      return
    if (!flight.bubble.isConnected) {
      const bubble = this.findBubble(flight.container)
      if (!bubble)
        return
      bubble.style.visibility = 'hidden'
      flight.bubble = bubble
    }
    const rect = flight.bubble.getBoundingClientRect()
    this.place(flight.clone, layer, { x: rect.left, y: rect.top - flight.riseOffset() })
  }

  /**
   * Follows a new rise of the history by `distance` pixels. The place where the bubble rests moves up at once, and the
   * copy takes that rise on top of its own move, so it moves with the messages and never jumps.
   */
  shift(distance: number) {
    this.flight?.clone.animate({ translate: [`0px ${distance}px`, '0px 0px'] }, { ...MOVE_TIMING, composite: 'add' })
  }

  /** Drops the message that the history shows and the text that flies, for example after a send that failed. */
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
    const id = this.message.value?.id
    if (!id)
      return undefined
    return container.querySelector<HTMLElement>(`[data-chat-message-id="${CSS.escape(id)}"] .chat-message-item-container`) ?? undefined
  }

  /** Puts the copy at a place on the screen, in the coordinates of the layer that holds it. */
  private place(clone: HTMLElement, layer: HTMLElement, at: { x: number, y: number }) {
    const origin = layer.getBoundingClientRect()
    clone.style.left = `${at.x - origin.left}px`
    clone.style.top = `${at.y - origin.top}px`
  }
}
