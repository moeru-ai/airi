import type { Live2DFocusTargetMode } from './eye-tracking'
import type { Live2DFocusFollowOptions, Live2DFocusOffsets } from './focus-follow'

import { describe, expect, it } from 'vitest'

import { createLive2DFocusFollow, defaultLive2DFocusFollowOptions } from './focus-follow'

const upperRight = { x: 0.8, y: 0.6 }

/** Runs the follower at a fixed frame rate and returns the offsets of the last frame. */
function run(options: Partial<Live2DFocusFollowOptions>, seconds: number, framesPerSecond = 60, mode: Live2DFocusTargetMode = 'follow'): Live2DFocusOffsets {
  const follower = createLive2DFocusFollow()
  const frame = { focus: upperRight, mode, elapsedSeconds: 1 / framesPerSecond }
  let offsets = follower.step(frame, { ...defaultLive2DFocusFollowOptions, ...options })
  for (let index = 1; index < Math.round(seconds * framesPerSecond); index++)
    offsets = follower.step(frame, { ...defaultLive2DFocusFollowOptions, ...options })
  return offsets
}

describe('createLive2DFocusFollow', () => {
  it('keeps the Pixi focus motion with the default options', () => {
    const offsets = run({}, 1 / 60)

    // The factors of `Cubism4InternalModel.updateFocus` in pixi-live2d-display 0.4.0.
    expect(offsets.ParamEyeBallX).toBeCloseTo(0.8)
    expect(offsets.ParamEyeBallY).toBeCloseTo(0.6)
    expect(offsets.ParamAngleX).toBeCloseTo(0.8 * 30)
    expect(offsets.ParamAngleY).toBeCloseTo(0.6 * 30)
    expect(offsets.ParamAngleZ).toBeCloseTo(0.8 * 0.6 * -30)
    expect(offsets.ParamBodyAngleX).toBeCloseTo(0.8 * 10)
  })

  it('limits the head without a change to the eyes', () => {
    const offsets = run({ headStrength: 0.5 }, 3)

    expect(offsets.ParamAngleX).toBeCloseTo(0.8 * 15)
    expect(offsets.ParamAngleZ).toBeCloseTo(0.8 * 0.6 * -15)
    expect(offsets.ParamBodyAngleX).toBeCloseTo(0.8 * 5)
    expect(offsets.ParamEyeBallX).toBeCloseTo(0.8)
  })

  it('limits the eyes without a change to the head', () => {
    const offsets = run({ eyeStrength: 0.25 }, 3)

    expect(offsets.ParamEyeBallX).toBeCloseTo(0.2)
    expect(offsets.ParamAngleX).toBeCloseTo(0.8 * 30)
  })

  it('covers 63 % of the distance after one time constant', () => {
    const offsets = run({ smoothingSeconds: 0.5 }, 0.5)

    expect(offsets.ParamAngleX / (0.8 * 30)).toBeCloseTo(1 - Math.exp(-1))
  })

  it('moves the same distance at 30 FPS and at 120 FPS', () => {
    const slow = run({ smoothingSeconds: 0.4, headStrength: 0.5 }, 0.3, 30)
    const fast = run({ smoothingSeconds: 0.4, headStrength: 0.5 }, 0.3, 120)

    expect(slow.ParamAngleX).toBeCloseTo(fast.ParamAngleX)
  })

  it('does not limit the idle focus', () => {
    const offsets = run({ headStrength: 0, eyeStrength: 0 }, 1, 60, 'idle')

    expect(offsets.ParamAngleX).toBeCloseTo(0.8 * 30)
    expect(offsets.ParamEyeBallX).toBeCloseTo(0.8)
  })

  it('fades the strength when the idle focus starts, so the head does not jump', () => {
    const follower = createLive2DFocusFollow()
    const options = { ...defaultLive2DFocusFollowOptions, headStrength: 0 }
    for (let index = 0; index < 180; index++)
      follower.step({ focus: upperRight, mode: 'follow', elapsedSeconds: 1 / 60 }, options)

    const firstIdleFrame = follower.step({ focus: upperRight, mode: 'idle', elapsedSeconds: 1 / 60 }, options)

    expect(firstIdleFrame.ParamAngleX).toBeGreaterThan(0)
    expect(firstIdleFrame.ParamAngleX).toBeLessThan(3)
  })

  it('keeps the strength while the focus returns to the center', () => {
    const follower = createLive2DFocusFollow()
    const options = { smoothingSeconds: 1, headStrength: 0, eyeStrength: 0 }
    for (let index = 0; index < 180; index++)
      follower.step({ focus: upperRight, mode: 'follow', elapsedSeconds: 1 / 60 }, options)

    let offsets = follower.step({ focus: { x: 0, y: 0 }, mode: 'center', elapsedSeconds: 1 / 60 }, options)
    for (let index = 0; index < 11; index++)
      offsets = follower.step({ focus: { x: 0, y: 0 }, mode: 'center', elapsedSeconds: 1 / 60 }, options)

    expect(offsets.ParamAngleX).toBeCloseTo(0)
    expect(offsets.ParamEyeBallX).toBeCloseTo(0)
  })
})
