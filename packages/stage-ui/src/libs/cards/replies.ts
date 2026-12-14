import type { ComputedRef, InjectionKey } from 'vue'

/**
 * How a card sends the next message of the owner, from a Suggestion or an Input. The reply card of a chat provides it.
 * A card without it, for example in a story, draws them disabled.
 */
export interface CardReplies {
  /** Sends the text. Resolves whether the chat took it. */
  send: (text: string) => Promise<boolean>
  /** True while the card cannot send, for example while a send runs, after the owner wrote again, or in an archived chat. */
  disabled: ComputedRef<boolean>
}

export const cardRepliesKey: InjectionKey<CardReplies> = Symbol('card-replies')

/**
 * How a part of a card script sends an event to its script, for example a press on a cell of a Board. Only the card of
 * a script provides it, so a card that the model wrote draws a Board without presses and a Button turned off.
 */
export interface CardEvents {
  emit: (name: string, value?: unknown) => void
  /** True while the card takes no events, for example after the owner wrote after the reply. */
  disabled: ComputedRef<boolean>
}

export const cardEventsKey: InjectionKey<CardEvents> = Symbol('card-events')
