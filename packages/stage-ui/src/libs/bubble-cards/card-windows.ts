import type { InjectionKey, Ref } from 'vue'

import type { CardViewState } from '../cards/view-state'
import type { CardPlace } from './card-ledger'

/** The place of a card in the chat. */
export type CardHome = Pick<CardPlace, 'sessionId' | 'messageId' | 'partId'>

/**
 * The windows that an app gives the cards of its replies. An app without windows of its own provides none, and its chat
 * then offers no button.
 */
export interface CardWindows {
  /** The cards that have a window, by `cardPlaceKey`. It is reactive. */
  readonly out: ReadonlySet<string>
  /**
   * The views of the cards that had a window, by `cardPlaceKey`. A view moves with its card. While the card has a window,
   * the view follows the changes there, so the chat draws the card as the owner left it.
   */
  readonly views: ReadonlyMap<string, CardViewState>
  /** Loads a window ahead. A chat calls it when it shows a card that can leave, so the window opens fast. */
  prepare: () => void
  /**
   * Opens a window for the card, in the size that the card has in the chat, in CSS pixels. `views` keeps `view` from now
   * on. Resolves once the card is in `out`. Rejects when no card draws the part.
   */
  open: (home: CardHome, size: { width: number, height: number }, view: CardViewState) => Promise<void>
  /** Closes the window of the card. */
  close: (home: CardHome) => void
}

export const cardWindowsKey: InjectionKey<CardWindows> = Symbol.for('airi:card-windows')

/**
 * The row of small buttons under a card. A card puts its own small buttons into it, so a card and its chat share one
 * row. Without a row, the card draws its buttons under itself. `false` is a place that shows none of them.
 */
export const cardActionsRowKey: InjectionKey<Readonly<Ref<HTMLElement | null>> | false> = Symbol.for('airi:card-actions-row')
