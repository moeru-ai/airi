import { describe, expect, it } from 'vitest'

import { IdleMotionPose } from './idle-motion-pose'

function createPose() {
  const parameters = { ids: ['body', 'shared', 'mouth', 'manual'], values: new Float32Array([1, 2, 3, 4]) }
  const parts = { ids: ['accessory'], opacities: new Float32Array([0]) }
  return { pose: new IdleMotionPose({ parameters, parts }), parameters: parameters.values, parts: parts.opacities }
}

describe('idle motion pose', () => {
  // Cubism saves evaluated motion parameters. A clip with fewer curves can leave the previous pose in place.
  it('restores outgoing-only values and retains a shared curve’s original baseline across switches', () => {
    const { pose, parameters } = createPose()
    pose.select([{ id: 'body', type: 1 }, { id: 'shared', type: 1 }], false)
    parameters.set([10, 20, 3, 40])
    pose.observeOutput()

    pose.select([{ id: 'shared', type: 1 }, { id: 'mouth', type: 1 }], false)
    expect([...parameters]).toEqual([1, 20, 3, 40])

    parameters.set([1, 21, 30, 40])
    pose.observeOutput()
    pose.select([{ id: 'mouth', type: 1 }], false)
    expect([...parameters]).toEqual([1, 2, 30, 40])
  })

  it('preserves manual parameter changes made during a clip and restores an outgoing part opacity', () => {
    const { pose, parameters, parts } = createPose()
    pose.select([{ id: 'body', type: 1 }, { id: 'accessory', type: 2 }], true)
    parameters[0] = 10
    parts[0] = 1
    pose.observeOutput()

    parameters[0] = 5
    pose.observeInput()
    parameters[0] = 11
    pose.observeOutput()
    pose.select([], true)

    expect(parameters[0]).toBe(5)
    expect(parts[0]).toBe(0)
  })

  it('follows the SDK when opacity curves target parameters', () => {
    const { pose, parameters, parts } = createPose()
    pose.select([{ id: 'body', type: 2 }], false)
    parameters[0] = 10
    parts[0] = 1
    pose.observeOutput()
    pose.select([], false)

    expect(parameters[0]).toBe(1)
    expect(parts[0]).toBe(1)
  })
})
