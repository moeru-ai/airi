/** The tones of a card. A tone sets the hue of the theme colors inside the card, for card programs and card scripts. */
export const CARD_TONES = ['sky', 'violet', 'lime', 'rose', 'amber'] as const

export type CardTone = (typeof CARD_TONES)[number]

/** The hue of each tone, in OKLCH degrees. The frame of a card sets it as `--chromatic-hue`. */
export const CARD_TONE_HUES: Record<CardTone, number> = { sky: 237, violet: 293, lime: 131, rose: 16, amber: 70 }

/** Whether a text names a tone. */
export function isCardTone(value: unknown): value is CardTone {
  return CARD_TONES.includes(value as CardTone)
}
