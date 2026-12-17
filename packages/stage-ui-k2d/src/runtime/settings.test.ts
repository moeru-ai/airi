import { expect, it } from 'vitest'

import { StageInteraction } from '../driver/interaction'
import { StageParameters } from './parameters'
import { FrameClock, resolveSettings } from './settings'

it('bounds stored controls and restores the model shadow', () => {
  const shade = { strength: 8, softness: 5 }
  const settings = resolveSettings({ x: 3, y: -2, zoom: Number.NaN, shadow: 0, opacity: -1 }, shade)
  expect(settings).toMatchObject({ x: 0.5, y: -0.5, zoom: 1, shadow: 0, softness: 5, opacity: 0 })
  expect(resolveSettings({}, shade).shadow).toBe(8)
  expect(resolveSettings({ maxFps: 0.05 }).maxFps).toBe(0)
})

it('uses independent tracking, blink and speech gains', () => {
  const motion = new StageInteraction()
  const params = new StageParameters()
  const face = { x: 250, y: 80, chin: { x: 250, y: 130 }, radius: 50 }
  motion.cursor = { x: 450, y: 240 }
  const settings = resolveSettings({ blink: 0, gaze: 0, head: 0, body: 0, lipSync: 1.5 })
  const speech = { sample: () => ({ open: 0.4, vowels: { I: 1, E: 0, U: 0, O: 0 } }), reset: () => {} }
  for (let i = 0; i < 90; i++) {
    const pose = params.sample(0.05, speech, settings.lipSync)
    motion.sample(0.05, face, pose, settings)
    expect(pose).toMatchObject({ eyeL: 1, eyeR: 1, yaw: 0, pitch: 0, gazeX: 0, bodyX: 0 })
    expect(pose.mouthOpen).toBeCloseTo(0.6)
  }
  const pose = params.sample()
  motion.sample(0.05, face, pose, { ...settings, head: 2 })
  expect(pose.yaw).toBe(30)
  expect(pose.bodyX).toBe(0)
})

it.each([30, 60, 90, 120])('limits a 144 Hz display to %i frames per second', (fps) => {
  const clock = new FrameClock()
  const deltas = Array.from({ length: 145 }, (_, index) => clock.sample(index * 1000 / 144, fps))
    .filter(delta => delta !== undefined)
  expect(deltas).toHaveLength(fps + 1)
  expect(deltas.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1)
  expect(clock.sample(10000, fps)).toBe(0.05)
  clock.reset()
  expect(clock.sample(11000, fps)).toBe(0)
  expect(clock.sample(11001, 0)).toBe(0.001)
})
