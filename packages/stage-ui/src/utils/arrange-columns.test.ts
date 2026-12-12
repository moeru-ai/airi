import { describe, expect, it } from 'vitest'

import { arrangeColumns } from './arrange-columns'

describe('arrangeColumns', () => {
  it('compares each column count by the heights at its own width', () => {
    // The long item grows in a narrower column, so one column is lower than two, although it holds every item.
    const heightOf = (item: string, count: number) => item === 'long' ? (count === 1 ? 300 : 700) : 100

    expect(arrangeColumns(['long', 'a', 'b'], 3, heightOf)).toEqual({ count: 1, columns: [['long', 'a', 'b']] })
    expect(arrangeColumns(['a', 'b', 'c'], 2, item => ({ a: 300, b: 200, c: 100 })[item] ?? 0)).toEqual({ count: 2, columns: [['a'], ['b', 'c']] })
  })
})
