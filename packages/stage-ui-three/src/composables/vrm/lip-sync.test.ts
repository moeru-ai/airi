import { VRMExpression, VRMExpressionManager } from '@pixiv/three-vrm-core'
import { describe, expect, it } from 'vitest'

import { VRMLipSync } from './lip-sync'

function createExpressions() {
  const expressions = new VRMExpressionManager()
  for (const name of ['aa', 'ih', 'ou', 'ee', 'oh', 'happy'])
    expressions.registerExpression(new VRMExpression(name))
  return expressions
}

describe('lip sync for VRM', () => {
  it('applies the five weights directly and releases only the mouth to the emote', () => {
    const expressions = createExpressions()
    const lipSync = new VRMLipSync()
    expressions.setValue('aa', 0.6)
    expressions.setValue('happy', 0.8)
    lipSync.update(expressions, undefined, 0.016)
    expect(expressions.getValue('aa')).toBe(0.6)
    expect(lipSync.active).toBe(false)

    lipSync.update(expressions, [0.25, 0.2, 0.15, 0.1, 0.05], 0.016)
    expect(lipSync.active).toBe(true)
    expect(expressions.getValue('aa')).toBe(0.25)
    expect(expressions.getValue('ih')).toBe(0.2)
    expect(expressions.getValue('ou')).toBe(0.15)
    expect(expressions.getValue('ee')).toBe(0.1)
    expect(expressions.getValue('oh')).toBe(0.05)

    lipSync.update(expressions, undefined, 0.1)
    expect(lipSync.active).toBe(true)
    expect(expressions.getValue('aa')).toBeCloseTo(0.125)
    lipSync.update(expressions, undefined, 0.1)
    expect(lipSync.active).toBe(false)
    expect(expressions.getValue('aa')).toBe(0)
    expect(expressions.getValue('ou')).toBe(0)
    expect(expressions.getValue('happy')).toBe(0.8)
  })

  it('keeps closures under speech control and clears the old model on replacement', () => {
    const lipSync = new VRMLipSync()
    const first = createExpressions()
    const next = createExpressions()
    next.setValue('aa', 0.3)

    lipSync.update(first, [0.7, 0, 0, 0, 0], 0.016)
    lipSync.update(first, [0, 0, 0, 0, 0], 0.25)
    expect(first.getValue('aa')).toBe(0)
    expect(lipSync.active).toBe(true)

    lipSync.update(first, [0, 0.45, 0, 0, 0], 0.016)
    lipSync.update(next, undefined, 0.016)
    expect(first.getValue('ih')).toBe(0)
    expect(next.getValue('aa')).toBe(0.3)
    expect(lipSync.active).toBe(false)
  })
})
