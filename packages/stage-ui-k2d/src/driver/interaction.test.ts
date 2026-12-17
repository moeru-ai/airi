import { expect, it } from 'vitest'

import { StageParameters } from '../runtime/parameters'
import { locateTouch, StageInteraction } from './interaction'

const face = { x: 300, y: 180, radius: 100, chin: { x: 300, y: 250 } }

it('rotates the touch bands with the projected face', () => {
  expect(locateTouch({ x: 300, y: 120 }, face).zone).toBe('pat')
  expect(locateTouch({ x: 265, y: 200 }, face)).toEqual({ zone: 'cheek', side: -1 })
  expect(locateTouch({ x: 300, y: 260 }, face).zone).toBe('shoulder')
  expect(locateTouch({ x: 400, y: 180 }, { ...face, chin: { x: 230, y: 180 } }).zone).toBe('pat')
})

it.each([30, 60, 120])('leads with the eyes, blinks and settles at %i Hz', (hz) => {
  const driver = new StageInteraction()
  const params = new StageParameters()
  const dt = 1 / hz
  driver.cursor = { x: 600, y: 55 }
  function frame() {
    const pose = params.sample(dt)
    const { drive } = driver.sample(dt, face, pose)
    expect(Object.values(drive).every(value => typeof value === 'boolean' || Number.isFinite(value))).toBe(true)
    return pose
  }
  const first = frame()
  expect(first.gazeX / 0.78).toBeGreaterThan(first.yaw / 23)
  expect(first.yaw / 23).toBeGreaterThan(first.bodyX / 0.62)
  for (let i = 1; i < hz * 2; i++)
    frame()
  const pose = frame()
  expect(pose.yaw).toBeCloseTo(23 * Math.tanh(1), 2)
  expect(pose.pitch).toBeCloseTo(16 * Math.tanh(0.5), 2)
  expect(pose.bodyX).toBeCloseTo(0.62 * Math.tanh(1), 2)
  driver.cancel()
  const recovery = Array.from({ length: hz * 2 }, frame)
  expect(recovery.some(pose => pose.eyeL === 0 && pose.eyeR === 0)).toBe(true)
  const last = recovery.at(-1)
  expect(last?.eyeL).toBe(1)
  expect(last?.yaw).toBeCloseTo(0, 3)
  expect(last?.bodyX).toBeCloseTo(0, 3)
})

it('mixes a full blink with speech, expression and independent eyelid controls', () => {
  const driver = new StageInteraction()
  const params = new StageParameters()
  params.emotion.setEmotion('happy', 1, 5000)
  params.set('ParamEyeLOpen', 0.44)
  const speech = { sample: () => ({ open: 0.6, vowels: { I: 1, E: 0, U: 0, O: 0 } }), reset: () => {} }
  const frame = () => {
    const pose = params.sample(0.05, speech)
    const { drive } = driver.sample(0.05, face, pose)
    expect(drive.mouthOpen).toBe(0.6)
    return pose
  }
  const frames = Array.from({ length: 66 }, frame)
  expect(frames[57]).toMatchObject({ eyeL: 0, eyeR: 0, mouthOpen: 0.6 })
  expect(frames[65].eyeL).toBeCloseTo(frames[65].eyeR / 2)
  expect(frames[65].eyeSmile).toBeGreaterThan(0)
})

it('consumes a touch once and limits drag impulses across a pause and cancellation', () => {
  const driver = new StageInteraction()
  const params = new StageParameters()
  const frame = (dt: number) => driver.sample(dt, face, params.sample(dt))
  driver.touch = { zone: 'pat', side: -1 }
  expect(frame(0).reaction).toBeUndefined()
  expect(frame(0.05)).toMatchObject({ reaction: { zone: 'pat' }, drive: { tapSide: -1 } })
  expect(frame(0.05).reaction).toBeUndefined()
  driver.drag = { x: 450, y: -300 }
  expect(frame(0.05)).toMatchObject({ dx: 80, dy: -80 })
  expect(driver.offset).toEqual(driver.drag)
  expect(frame(0.05).dx).toBe(0)
  driver.cancel()
  expect(frame(0)).toMatchObject({ dx: 0, dy: 0, drive: { velYaw: 0 } })
  expect(driver.offset.x).toBe(450)
  for (let i = 0; i < 120; i++)
    frame(1 / 60)
  expect(driver.offset).toEqual({ x: 0, y: 0 })
  expect(frame(0.05).drive.patW).toBe(0)
})
