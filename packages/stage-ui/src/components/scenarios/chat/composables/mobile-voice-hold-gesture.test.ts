import { describe, expect, it } from 'vitest'

import {
  CENTER_HYSTERESIS_PX,
  ENTER_ACTION_DISTANCE_PX,
  EXIT_ACTION_DISTANCE_PX,
  resolveMobileVoiceHoldZone,
} from './mobile-voice-hold-gesture'

const cancelRect = { left: 16, right: 180, top: 610, bottom: 666 }
const transcribeRect = { left: 210, right: 374, top: 610, bottom: 666 }

describe('resolveMobileVoiceHoldZone', () => {
  it('stays in send while the pointer remains near the bottom hold bar', () => {
    expect(resolveMobileVoiceHoldZone({
      clientX: 195,
      clientY: 740,
      startY: 760,
      viewportWidth: 390,
      cancelRect,
      transcribeRect,
      currentZone: 'send',
    })).toBe('send')
  })

  it('hits cancel and transcribe pills directly including touch padding', () => {
    expect(resolveMobileVoiceHoldZone({
      clientX: 90,
      clientY: 640,
      startY: 760,
      viewportWidth: 390,
      cancelRect,
      transcribeRect,
      currentZone: 'send',
    })).toBe('cancel')

    expect(resolveMobileVoiceHoldZone({
      clientX: 300,
      clientY: 640,
      startY: 760,
      viewportWidth: 390,
      cancelRect,
      transcribeRect,
      currentZone: 'send',
    })).toBe('transcribe')
  })

  it('uses vertical hysteresis so small finger tremor near the threshold does not flicker', () => {
    // Entering requires moving up at least ENTER_ACTION_DISTANCE_PX (56 px).
    expect(resolveMobileVoiceHoldZone({
      clientX: 80,
      clientY: 760 - ENTER_ACTION_DISTANCE_PX + 2,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'send',
    })).toBe('send')

    expect(resolveMobileVoiceHoldZone({
      clientX: 80,
      clientY: 760 - ENTER_ACTION_DISTANCE_PX,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'send',
    })).toBe('cancel')

    // Once active, dropping slightly inside the hysteresis band keeps the active zone.
    expect(resolveMobileVoiceHoldZone({
      clientX: 80,
      clientY: 760 - EXIT_ACTION_DISTANCE_PX - 4,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'cancel',
    })).toBe('cancel')

    // Dropping below EXIT_ACTION_DISTANCE_PX returns to send.
    expect(resolveMobileVoiceHoldZone({
      clientX: 80,
      clientY: 760 - EXIT_ACTION_DISTANCE_PX + 2,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'cancel',
    })).toBe('send')
  })

  it('uses horizontal midpoint hysteresis when sliding between cancel and transcribe', () => {
    const midpoint = 390 / 2

    // Slightly past midpoint stays in cancel until crossing CENTER_HYSTERESIS_PX.
    expect(resolveMobileVoiceHoldZone({
      clientX: midpoint + CENTER_HYSTERESIS_PX - 4,
      clientY: 500,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'cancel',
    })).toBe('cancel')

    expect(resolveMobileVoiceHoldZone({
      clientX: midpoint + CENTER_HYSTERESIS_PX,
      clientY: 500,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'cancel',
    })).toBe('transcribe')

    // Mirror: staying in transcribe until crossing left by CENTER_HYSTERESIS_PX.
    expect(resolveMobileVoiceHoldZone({
      clientX: midpoint - CENTER_HYSTERESIS_PX + 4,
      clientY: 500,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'transcribe',
    })).toBe('transcribe')

    expect(resolveMobileVoiceHoldZone({
      clientX: midpoint - CENTER_HYSTERESIS_PX,
      clientY: 500,
      startY: 760,
      viewportWidth: 390,
      currentZone: 'transcribe',
    })).toBe('cancel')
  })
})
