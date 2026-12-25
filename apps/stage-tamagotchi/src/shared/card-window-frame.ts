/**
 * The space of a card window around its card, in CSS pixels of its page. The page lays out the card with it, and the
 * main process adds it to the size of the card. It keeps its size while the card scales.
 */
export const CARD_WINDOW_FRAME = {
  /** The round corners of the panel, as in the floating chat. */
  radius: 28,
  /** The space beside and under the card. A card has 16px corners, so they share their centers with those of the panel. */
  side: 12,
  /** The bar with the button of the window. */
  top: 44,
  /** The button in the bar. A window gets no narrower than its button and a grip of the same size beside it. */
  button: 28,
} as const
