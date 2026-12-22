/**
 * TypeScript port of Subnext's quantized multiple-choice attention allocator.
 * Source: https://github.com/s-b-repo/subnext/blob/89d4fc33ac0e25f04bfc054ae3fa06eaaf773ee0/src/budget.rs
 * MIT license: ../../third-party/subnext-license.txt
 */

/** One representation of a memory. Costs include the serialized framing, in UTF-8 bytes. */
export interface MemoryChoice<T> {
  value: T
  cost: number
  utility: number
}

/** Pinned memories reserve their cheapest representation before optional memories compete for space. */
export interface MemoryCandidate<T> {
  id: string
  options: MemoryChoice<T>[]
  pinned: boolean
}

/**
 * Chooses at most one representation per memory without exceeding the byte budget.
 * Costs round up to at most 400 capacity buckets. Pinned overflow is explicit and never increases the budget.
 * Inputs stay intact. Candidate order breaks utility ties.
 */
export function allocateMemory<T>(candidates: MemoryCandidate<T>[], budgetBytes: number) {
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0)
    throw new RangeError('Memory budget must be a nonnegative safe integer.')
  const chosen = new Map<string, MemoryChoice<T>>()
  const ids = new Set<string>()
  let reservedBytes = 0
  let overflow = false
  for (const candidate of candidates) {
    if (ids.has(candidate.id))
      throw new Error('Memory candidates must have distinct ids.')
    ids.add(candidate.id)
    for (const option of candidate.options) {
      if (!Number.isSafeInteger(option.cost) || option.cost < 0 || !Number.isFinite(option.utility))
        throw new RangeError('Memory choices need nonnegative integer costs and finite utility.')
    }
    if (!candidate.pinned)
      continue
    const cheapest = candidate.options.toSorted((a, b) => a.cost - b.cost || b.utility - a.utility)[0]
    if (!cheapest) {
      overflow = true
      continue
    }
    chosen.set(candidate.id, cheapest)
    reservedBytes += cheapest.cost
  }

  if (reservedBytes > budgetBytes) {
    const forced = [...chosen].sort((a, b) => b[1].utility - a[1].utility)
    chosen.clear()
    let remaining = budgetBytes
    for (const [id, option] of forced) {
      if (option.cost <= remaining) {
        chosen.set(id, option)
        remaining -= option.cost
      }
    }
    overflow = true
  }
  else {
    const freeBytes = budgetBytes - reservedBytes
    const quantum = Math.max(1, Math.ceil(freeBytes / 400))
    const buckets = Math.floor(freeBytes / quantum)
    const items = candidates.map((candidate) => {
      const base = chosen.get(candidate.id)
      const choices: Array<{ cost: number, utility: number, option: MemoryChoice<T> | undefined }> = [
        { cost: 0, utility: 0, option: base },
      ]
      for (const option of candidate.options) {
        if (base && option.cost <= base.cost)
          continue
        choices.push({
          cost: Math.ceil((option.cost - (base?.cost ?? 0)) / quantum),
          utility: option.utility - (base?.utility ?? 0),
          option,
        })
      }
      return { id: candidate.id, choices }
    })
    let values = new Float64Array(buckets + 1)
    const back: Int32Array[] = []
    for (const item of items) {
      const next = new Float64Array(buckets + 1).fill(Number.NEGATIVE_INFINITY)
      const picks = new Int32Array(buckets + 1)
      for (let capacity = 0; capacity <= buckets; capacity++) {
        for (const [index, choice] of item.choices.entries()) {
          if (choice.cost > capacity)
            continue
          const total = values[capacity - choice.cost]! + choice.utility
          if (total > next[capacity]!) {
            next[capacity] = total
            picks[capacity] = index
          }
        }
      }
      values = next
      back.push(picks)
    }
    let capacity = 0
    for (let index = 1; index <= buckets; index++) {
      if (values[index]! > values[capacity]!)
        capacity = index
    }
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!
      const choice = item.choices[back[index]![capacity]!]!
      if (choice.option)
        chosen.set(item.id, choice.option)
      capacity -= choice.cost
    }
  }
  return {
    chosen,
    bytes: [...chosen.values()].reduce((total, option) => total + option.cost, 0),
    dropped: candidates.filter(candidate => !chosen.has(candidate.id)).map(candidate => candidate.id),
    overflow,
  }
}
