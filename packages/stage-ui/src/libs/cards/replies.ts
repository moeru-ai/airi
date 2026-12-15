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
