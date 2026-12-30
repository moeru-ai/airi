import type { Scope } from './contracts'

export const dimensions = 384

/** Durable profile identity includes tokenizer and quantizer revisions. */
export const vectorProfile = 'e5-small-int8/786836c2/71194d3c/compact-unigram/06d49a51/tok512/i8-cosine-v1'

export interface Embedder {
  embed: (text: string, role: 'query' | 'passage') => Promise<Float32Array>
  close: () => Promise<void>
}

export interface Vector {
  value: Uint8Array
  norm: number
}

interface IndexedVector extends Vector {
  id: number
  scope: Scope
  from: number
  until?: number
}

/** Symmetric per-vector quantization uses the stored inverse integer-vector norm for cosine. */
export function quantize(input: Float32Array): Vector {
  if (input.length !== dimensions)
    throw new Error('invalid-vector-dimensions')
  let max = 0
  for (const value of input) {
    if (!Number.isFinite(value))
      throw new Error('invalid-vector-value')
    max = Math.max(max, Math.abs(value))
  }
  if (!max)
    throw new Error('empty-vector')

  const values = new Int8Array(dimensions)
  let squares = 0
  for (let index = 0; index < dimensions; index++) {
    const value = Math.round(input[index] * 127 / max)
    values[index] = value
    squares += value * value
  }
  return { value: new Uint8Array(values.buffer), norm: 1 / Math.sqrt(squares) }
}

const blockSize = 256

function scopeKey(scope: Scope): string {
  return JSON.stringify([scope.user, scope.character])
}

class VectorBlock {
  values = new Int8Array(blockSize * dimensions)
  ids = new Float64Array(blockSize)
  norms = new Float64Array(blockSize)
  from = new Float64Array(blockSize)
  until = new Float64Array(blockSize)
}

class VectorGroup {
  blocks: VectorBlock[] = []
  positions = new Map<number, number>()

  add(row: IndexedVector): void {
    const index = this.positions.size
    const block = this.blocks[Math.floor(index / blockSize)] ?? new VectorBlock()
    if (index % blockSize === 0)
      this.blocks.push(block)
    const offset = index % blockSize
    const position = offset * dimensions
    block.values.set(new Int8Array(row.value.buffer, row.value.byteOffset, dimensions), position)
    block.ids[offset] = row.id
    block.norms[offset] = row.norm
    block.from[offset] = row.from
    block.until[offset] = row.until ?? Infinity
    this.positions.set(row.id, index)
  }

  delete(id: number): void {
    const position = this.positions.get(id)
    if (position === undefined)
      return
    const last = this.positions.size - 1
    this.positions.delete(id)
    const tail = this.blocks[Math.floor(last / blockSize)]
    const source = last % blockSize
    if (position !== last) {
      const block = this.blocks[Math.floor(position / blockSize)]
      const target = position % blockSize
      block.values.set(tail.values.subarray(source * dimensions, (source + 1) * dimensions), target * dimensions)
      block.ids[target] = tail.ids[source]
      block.norms[target] = tail.norms[source]
      block.from[target] = tail.from[source]
      block.until[target] = tail.until[source]
      this.positions.set(block.ids[target], position)
    }
    tail.values.fill(0, source * dimensions, (source + 1) * dimensions)
    tail.ids[source] = 0
    tail.norms[source] = 0
    tail.from[source] = 0
    tail.until[source] = 0
    if (source === 0)
      this.blocks.pop()
  }

  close(id: number, until: number): void {
    const position = this.positions.get(id)
    if (position !== undefined)
      this.blocks[Math.floor(position / blockSize)].until[position % blockSize] = until
  }
}

/** Revision vectors use scoped blocks and exact validity intervals. SQLite remains authoritative. */
export class DenseIndex {
  #groups = new Map<string, VectorGroup>()
  #count = 0

  get size(): number { return this.#count }

  add(rows: Iterable<IndexedVector>): void {
    for (const row of rows) {
      const key = scopeKey(row.scope)
      let group = this.#groups.get(key)
      if (!group) {
        group = new VectorGroup()
        this.#groups.set(key, group)
      }
      if (group.positions.has(row.id))
        group.delete(row.id)
      else
        this.#count++
      group.add(row)
    }
  }

  delete(id: number, scope: Scope): void {
    const key = scopeKey(scope)
    const group = this.#groups.get(key)
    if (!group?.positions.has(id))
      return
    group.delete(id)
    this.#count--
    if (!group.positions.size)
      this.#groups.delete(key)
  }

  close(id: number, scope: Scope, until: number): void {
    this.#groups.get(scopeKey(scope))?.close(id, until)
  }

  search(query: Float32Array, scope: Scope, global: boolean, asOf: number, check: () => void, limit = 24, floor = 0.72, history?: { earliest: number, closedOnly: boolean }, eligible?: ReadonlySet<number>): Map<number, number> {
    const best: { id: number, score: number }[] = []
    const scopes = global ? [scope, { user: scope.user, character: '*' }] : [scope]
    for (const selected of scopes) {
      const group = this.#groups.get(scopeKey(selected))
      if (!group)
        continue
      for (const block of group.blocks) {
        check()
        const { ids, norms, from, until, values } = block
        for (let row = 0; row < blockSize; row++) {
          if (!norms[row] || from[row] > asOf)
            continue
          if (history ? until[row] <= history.earliest || (history.closedOnly && until[row] === Infinity) : until[row] !== Infinity)
            continue
          const id = ids[row]
          if (eligible && !eligible.has(id))
            continue
          let dot = 0
          const offset = row * dimensions
          for (let column = 0; column < dimensions; column += 4) {
            const index = offset + column
            dot += query[column] * values[index]
            dot += query[column + 1] * values[index + 1]
            dot += query[column + 2] * values[index + 2]
            dot += query[column + 3] * values[index + 3]
          }
          const score = dot * norms[row]
          const tail = best.at(-1)
          if (score < floor || (best.length === limit && tail && (score < tail.score || (score === tail.score && id >= tail.id))))
            continue
          const ahead = best.findIndex(hit => score > hit.score || (score === hit.score && id < hit.id))
          best.splice(ahead < 0 ? best.length : ahead, 0, { id, score })
          if (best.length > limit)
            best.pop()
        }
      }
    }
    return new Map(best.map(({ id, score }) => [id, score]))
  }
}
