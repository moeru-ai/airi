// The look of the small cards in one place. The cards of a reply and the approval card read these values, so a change
// here changes every card the same way.

/**
 * The surface of a card. In dark mode the fill sets the card apart, as for the chat bubbles. A card inherits the shadow
 * color of the bubble around it, and that light color draws a bright edge under a dark card.
 */
export const cardSurfaceClasses = ['w-full overflow-hidden rounded-2xl', 'bg-white shadow-sm dark:bg-neutral-900 dark:shadow-none']

/** The head of a card, with the title and the large icon behind it. */
export const cardHeadClasses = ['relative overflow-hidden px-2.5 pb-2 pt-2.5', 'bg-gradient-to-br from-primary-100 to-primary-50 dark:from-primary-900/70 dark:to-primary-950/50']

/** The large icon behind the head. */
export const cardWatermarkClasses = 'pointer-events-none absolute -right-2.5 -top-3 -rotate-8 text-[96px] text-primary-500 opacity-[.14]'

/** The square of the icon in the head. The card is 16px round and the head has 10px padding, so the square is 6px round. */
export const cardIconSquareClasses = ['size-7 shrink-0 grid place-items-center rounded-md', 'bg-primary-500 text-white']

/** The title in the head. */
export const cardTitleClasses = ['min-w-0 truncate text-[13px] font-semibold leading-tight', 'text-neutral-800 dark:text-neutral-50']

/** The tray at the bottom of a card. The card is 16px round and the tray has 10px padding, so its controls are 6px round. */
export const cardTrayClasses = ['px-2.5 pb-2.5 pt-2', 'bg-primary-50/80 dark:bg-primary-950/45']

/** The color of the thin line between two items of a list. */
export const cardListLineClasses = 'border-neutral-200/70 dark:border-neutral-700/70'

/** The curve of an edge that moves, for example the bottom of a table that shows all rows. */
export const cardEdgeMotionClasses = 'duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none'
