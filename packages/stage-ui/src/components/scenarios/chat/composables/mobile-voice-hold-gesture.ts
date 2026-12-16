/** Active release outcome while the user holds the mobile voice bar. */
export type MobileVoiceHoldZone = 'send' | 'cancel' | 'transcribe'

export interface HoldRect {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

export interface MobileVoiceHoldZoneInput {
  readonly clientX: number
  readonly clientY: number
  readonly startY: number
  readonly viewportWidth: number
  readonly cancelRect?: HoldRect | null
  readonly transcribeRect?: HoldRect | null
  readonly currentZone: MobileVoiceHoldZone
}

/** Upward travel needed to enter the upper cancel/transcribe zone from the bottom bar. */
export const ENTER_ACTION_DISTANCE_PX = 56
/** Upward travel below which the gesture returns to send, giving a 16 px hysteresis band. */
export const EXIT_ACTION_DISTANCE_PX = 40
/** Horizontal deadband around the midpoint so resting near center does not flicker between cancel and transcribe. */
export const CENTER_HYSTERESIS_PX = 16
/** Extra touch padding around the cancel and transcribe pills. */
export const PILL_HIT_PADDING_PX = 12

function containsPoint(rect: HoldRect | null | undefined, x: number, y: number, padding: number) {
  if (!rect || (rect.right <= rect.left && rect.bottom <= rect.top))
    return false
  return x >= rect.left - padding
    && x <= rect.right + padding
    && y >= rect.top - padding
    && y <= rect.bottom + padding
}

/**
 * Resolves whether releasing at the pointer position sends, cancels, or transcribes.
 * Uses direct pill hit-testing first, then a vertical hysteresis band and horizontal midpoint hysteresis.
 */
export function resolveMobileVoiceHoldZone(input: MobileVoiceHoldZoneInput): MobileVoiceHoldZone {
  const { clientX, clientY, startY, viewportWidth, cancelRect, transcribeRect, currentZone } = input

  if (containsPoint(cancelRect, clientX, clientY, PILL_HIT_PADDING_PX))
    return 'cancel'
  if (containsPoint(transcribeRect, clientX, clientY, PILL_HIT_PADDING_PX))
    return 'transcribe'

  const lifted = startY - clientY
  const actionCeiling = Math.max(cancelRect?.bottom ?? -Infinity, transcribeRect?.bottom ?? -Infinity)
  const aboveBottomArc = Number.isFinite(actionCeiling) && clientY <= actionCeiling + PILL_HIT_PADDING_PX

  const inUpperZone = currentZone === 'send'
    ? lifted >= ENTER_ACTION_DISTANCE_PX || aboveBottomArc
    : lifted > EXIT_ACTION_DISTANCE_PX || aboveBottomArc

  if (!inUpperZone)
    return 'send'

  const midpoint = viewportWidth / 2
  if (currentZone === 'cancel')
    return clientX >= midpoint + CENTER_HYSTERESIS_PX ? 'transcribe' : 'cancel'
  if (currentZone === 'transcribe')
    return clientX <= midpoint - CENTER_HYSTERESIS_PX ? 'cancel' : 'transcribe'

  return clientX < midpoint ? 'cancel' : 'transcribe'
}
