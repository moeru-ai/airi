import { describe, expect, it } from 'vitest'

import { resolveLayer2DExpression } from './layer2d-emotions'

const testSignalFaces = ['Smile', 'Laugh', 'Surprised', 'Sad', 'Angry', 'Nervous', 'Confused', 'Starry']

describe('resolveLayer2DExpression', () => {
  it('returns undefined for neutral', () => {
    expect(resolveLayer2DExpression('neutral', testSignalFaces)).toBeUndefined()
  })

  it('matches exact expression names regardless of case', () => {
    expect(resolveLayer2DExpression('angry', testSignalFaces)).toBe('Angry')
    expect(resolveLayer2DExpression('surprised', testSignalFaces)).toBe('Surprised')
  })

  it('falls back to alias candidates for Layer2D expression libraries', () => {
    expect(resolveLayer2DExpression('happy', testSignalFaces)).toBe('Smile')
    expect(resolveLayer2DExpression('awkward', testSignalFaces)).toBe('Nervous')
    expect(resolveLayer2DExpression('question', testSignalFaces)).toBe('Confused')
    expect(resolveLayer2DExpression('curious', testSignalFaces)).toBe('Starry')
  })

  it('prefers exact happy over smile when present', () => {
    expect(resolveLayer2DExpression('happy', ['Smile', 'Happy'])).toBe('Happy')
  })

  it('returns undefined when no expression matches', () => {
    expect(resolveLayer2DExpression('happy', ['Angry'])).toBeUndefined()
  })
})
