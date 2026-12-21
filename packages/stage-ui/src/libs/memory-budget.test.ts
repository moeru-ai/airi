import type { MemoryCandidate } from './memory-budget'

import { describe, expect, it } from 'vitest'

import { allocateMemory } from './memory-budget'

describe('subnext memory budget port', () => {
  it('demotes representations before dropping memories', () => {
    const candidates = ['a', 'b'].map(id => ({ id, pinned: false, options: [
      { value: 'summary', cost: 10, utility: 1 },
      { value: 'body', cost: 90, utility: 1.4 },
    ] }))
    const plan = allocateMemory(candidates, 100)
    expect(plan.bytes).toBe(100)
    expect(plan.chosen.size).toBe(2)
    expect([...plan.chosen.values()].map(choice => choice.value).sort()).toEqual(['body', 'summary'])
    expect(plan.overflow).toBe(false)
  })

  it('reserves pinned constraints and reports impossible reservations', () => {
    const candidates = [
      { id: 'boundary', pinned: true, options: [{ value: 'constraint', cost: 30, utility: 0.1 }] },
      { id: 'trivia', pinned: false, options: [{ value: 'fact', cost: 30, utility: 5 }] },
    ]
    expect([...allocateMemory(candidates, 30).chosen.keys()]).toEqual(['boundary'])
    const overflow = allocateMemory(candidates, 20)
    expect(overflow.overflow).toBe(true)
    expect(overflow.bytes).toBe(0)
    expect(overflow.dropped).toEqual(['boundary', 'trivia'])
    expect(allocateMemory([{ id: 'missing', pinned: true, options: [] }], 30).overflow).toBe(true)
  })

  it('rounds upgrades up and never exceeds budgets', () => {
    const candidates = Array.from({ length: 60 }, (_, index) => ({ id: String(index), pinned: index === 0, options: [
      { value: 'summary', cost: 7, utility: 1 },
      { value: 'body', cost: 39, utility: 2 },
    ] }))
    for (const budget of [0, 7, 17, 250, 4000]) {
      const plan = allocateMemory(candidates, budget)
      expect(plan.bytes).toBeLessThanOrEqual(budget)
      expect(plan.chosen.size + plan.dropped.length).toBe(candidates.length)
    }
  })

  it('matches exhaustive selection for small exact budgets', () => {
    for (let trial = 0; trial < 20; trial++) {
      const candidates: MemoryCandidate<number>[] = Array.from({ length: 4 }, (_, index) => ({
        id: String(index),
        pinned: index === 0,
        options: [
          { value: 0, cost: (trial + index) % 5 + 1, utility: (trial * 3 + index) % 7 + 1 },
          { value: 1, cost: (trial + index) % 5 + 6, utility: (trial * 5 + index) % 9 + 2 },
        ],
      }))
      const budget = 15 + trial
      function best(index: number, remaining: number): number {
        const candidate = candidates[index]
        if (!candidate)
          return 0
        const values = candidate.pinned ? [Number.NEGATIVE_INFINITY] : [best(index + 1, remaining)]
        for (const choice of candidate.options) {
          if (choice.cost <= remaining)
            values.push(choice.utility + best(index + 1, remaining - choice.cost))
        }
        return Math.max(...values)
      }
      const result = allocateMemory(candidates, budget)
      expect([...result.chosen.values()].reduce((sum, option) => sum + option.utility, 0)).toBe(best(0, budget))
    }
  })

  it('rejects malformed costs and duplicate candidates', () => {
    expect(() => allocateMemory([], -1)).toThrow(RangeError)
    expect(() => allocateMemory([{ id: 'a', options: [{ value: '', cost: 0.5, utility: 1 }], pinned: false }], 10)).toThrow(RangeError)
    expect(() => allocateMemory([{ id: 'a', options: [], pinned: false }, { id: 'a', options: [], pinned: false }], 10)).toThrow('distinct ids')
  })
})
