import type { K2DEmotion } from './emotions'

import { expect, it, vi } from 'vitest'

import { createActingDirector } from '../assets/js/acting-director'
import { StageParameters } from './parameters'

it('clamps angles, inverts gaze and ignores non-finite inputs', () => {
  const params = new StageParameters()
  expect(params.sample()).toMatchObject({ eyeR: 1, eyeL: 1, mouthOpen: 0 })
  params.set('ParamAngleX', 30)
  params.set('ParamEyeBallY', 0.5)
  params.set('ParamEyeBallY', Number.NaN)
  params.set('ParamEyeLOpen', 0.44)
  expect(params.sample()).toMatchObject({ yaw: 30, gazeY: -0.5, eyeL: 0.5 })
})

it('only rounds the mouth while open', () => {
  const params = new StageParameters()
  params.set('ParamU', 1)
  expect(params.sample()).toMatchObject({ mouthRound: 0, mouthWidth: 1 })
  params.set('ParamMouthOpenY', 1)
  expect(params.sample()).toMatchObject({ mouthRound: 0.55, mouthWidth: 0.86 })
})

it('does not reopen the mouth after speech interrupts an idle sigh', () => {
  const director = createActingDirector()
  director.triggerReaction('serene_sigh', 0)
  expect(director.step(0.016, 1200, {}).mouthOpen).toBeGreaterThan(0)
  director.step(0.016, 1250, { speaking: true })
  expect(director.step(0.016, 1500, {}).mouthOpen).toBe(0)
})

it('preserves the model brow and iris defaults before and after expressions', () => {
  const params = new StageParameters({ browShow: 0.35, irisSize: 0.2 })
  const idle = params.sample()
  expect(idle).toMatchObject({ browShow: 0.35, irisSize: 0.2 })
  params.emotion.setEmotion('angry')
  expect(params.sample(0.15).browShow).toBe(1)
  params.emotion.setEmotion('surprised')
  expect(params.sample(0.15).irisSize).toBeLessThan(idle.irisSize)
  params.emotion.setEmotion('neutral')
  expect(params.sample(0.35)).toEqual(idle)
})

const expressions = [
  'happy',
  'sad',
  'angry',
  'surprised',
  'shy',
  'excited',
  'sleepy',
  'think',
  'question',
  'curious',
  'awkward',
] satisfies K2DEmotion[]

it.each(expressions)('scales %s and releases to the original pose on frame time', (name) => {
  const params = new StageParameters()
  params.set('ParamAngleX', 2)
  const idle = params.sample()
  const ranges = [0.2, 0.5, 1].map((strength) => {
    params.emotion.setEmotion(name, strength)
    expect(params.sample(0)).toEqual(idle)
    const peak = params.sample(0.15)
    expect(params.sample(0.1).browY).toBeCloseTo(peak.browY)
    expect(params.sample(1.75)).toEqual(idle)
    return Math.abs(peak.yaw - idle.yaw) + Math.abs(peak.pitch - idle.pitch) + Math.abs(peak.roll) + Math.abs(peak.browY)
  })
  expect(ranges[0]).toBeGreaterThan(0)
  expect(ranges[1]).toBeGreaterThan(ranges[0])
  expect(ranges[2]).toBeGreaterThan(ranges[1])
})

it('blends from the last frame, preserves a blink and accepts neutral before timeout', () => {
  const params = new StageParameters()
  params.set('ParamEyeLOpen', 0)
  params.emotion.setEmotion('happy', 2)
  const smile = params.sample(0.15)
  expect(smile.eyeL).toBe(0)
  expect(smile.eyeSmile).toBeGreaterThan(0)
  params.emotion.setEmotion('angry')
  expect(params.sample(0)).toEqual(smile)
  const middle = params.sample(0.075)
  expect(middle.eyeSmile).toBeCloseTo(smile.eyeSmile / 2)
  expect(middle.browAngle).toBeGreaterThan(0)
  params.emotion.setEmotion('neutral')
  expect(params.sample(0)).toEqual(middle)
  expect(params.sample(0.35)).toMatchObject({ eyeSmile: 0, eyeL: 0, browAngle: 0 })
})

it('holds for the requested milliseconds and rejects invalid input', () => {
  const params = new StageParameters()
  params.emotion.setEmotion('sleepy', 1, 250)
  const peak = params.sample(0.15)
  params.emotion.setEmotion('sad', Number.NaN)
  expect(params.sample(0.25)).toEqual(peak)
  expect(params.sample(0.35).eyeR).toBeCloseTo(1)
})

it('samples one speech frame, consumes surprise and preserves emotion form through speech pauses', () => {
  const params = new StageParameters()
  const vowels = { I: 0, E: 0, U: 0, O: 0 }
  const speech = { sample: vi.fn(() => ({ open: 0, vowels })), reset: vi.fn() }
  params.emotion.setEmotion('surprised')
  expect(params.sample(0.15).mouthOpen).toBeGreaterThan(0)
  expect(params.sample(0.01, speech)).toMatchObject({ mouthOpen: 0, speaking: true })
  expect(speech.sample).toHaveBeenCalledExactlyOnceWith(0.01)
  expect(params.sample(0.01).mouthOpen).toBe(0)
  params.emotion.setEmotion('happy')
  speech.sample.mockReturnValueOnce({ open: 0.8, vowels: { ...vowels, I: 0.5 } })
  const wide = params.sample(0.15, speech)
  expect(wide.mouthForm).toBeGreaterThan(0)
  expect(wide.mouthWidth).toBeGreaterThan(1)
  speech.sample.mockReturnValueOnce({ open: 0.8, vowels: { ...vowels, O: 0.5 } })
  expect(params.sample(0.02, speech).mouthWidth).toBeLessThan(1)
  expect(params.sample(0.02, speech)).toMatchObject({ mouthWidth: 1, mouthOpen: 0, mouthForm: wide.mouthForm })
})
