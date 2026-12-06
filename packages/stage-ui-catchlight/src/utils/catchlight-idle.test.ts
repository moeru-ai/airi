import { describe, expect, it } from 'vitest'

import { catchlightIdlePool, nextCatchlightIdleClip } from './catchlight-idle'

const clips = ['idle', 'wave', 'idle_shift', 'idle_stretch']

describe('catchlightIdlePool', () => {
  it('gives each idle clip for the random mode', () => {
    expect(catchlightIdlePool('random', '', clips)).toEqual(['idle', 'idle_shift', 'idle_stretch'])
  })

  it('gives the selected clip for the clip mode, with or without the idle prefix', () => {
    expect(catchlightIdlePool('clip', 'wave', clips)).toEqual(['wave'])
    expect(catchlightIdlePool('clip', 'idle_shift', clips)).toEqual(['idle_shift'])
  })

  it('gives no clip when the model does not have the selected clip', () => {
    expect(catchlightIdlePool('clip', 'dance', clips)).toEqual([])
  })

  it('gives no clip for the none mode', () => {
    expect(catchlightIdlePool('none', 'idle', clips)).toEqual([])
  })
})

describe('nextCatchlightIdleClip', () => {
  it('does not repeat the current clip', () => {
    for (let i = 0; i < 50; i++)
      expect(nextCatchlightIdleClip(['idle', 'idle_shift'], 'idle')).toBe('idle_shift')
  })

  it('repeats the only clip of a pool', () => {
    expect(nextCatchlightIdleClip(['idle'], 'idle')).toBe('idle')
  })

  it('gives no clip for an empty pool', () => {
    expect(nextCatchlightIdleClip([], 'idle')).toBeUndefined()
  })
})
