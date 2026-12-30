import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

// ORT 1.27 writes the kernel type resolver in hash table iteration order.
// Only the pinned CPU graph has this layout. Never accept an alternative graph.
const graphStart = 2604
const graphHash = 'e5c4c700d284281ea799b09491d7691edb4149dc4f2339f45c172a99290fe94f'
// The vectors use sorted keys. These indices specify physical storage order
// for this release, including shared type strings and deduplicated vtables.
const operatorOrder = [11, 8, 2, 0, 14, 4, 1, 10, 15, 6, 13, 3, 7, 19, 12, 5, 9, 17, 16, 18]
const typeOrder = new Map([
  [3, [2, 0, 1]],
  [4, [1, 0]],
  [5, [1, 0, 2]],
  [8, [1, 0]],
  [9, [1, 0]],
  [10, [1, 0]],
  [15, [1, 0]],
  [18, [1, 0, 2]],
  [19, [1, 0]],
])

function check(ok) {
  if (!ok)
    throw new Error('unexpected-ort-kernel-layout')
}

// Read the three nested vectors defined in ORT's ort.fbs. All offsets are relative.
function readResolver(bytes) {
  const u32 = pos => bytes.readUInt32LE(pos)
  const target = pos => pos + u32(pos)
  function field(table, index) {
    const layout = table - bytes.readInt32LE(table)
    const offset = 4 + 2 * index
    return bytes.readUInt16LE(layout) > offset ? bytes.readUInt16LE(layout + offset) : 0
  }
  function vector(pos, read) {
    const start = target(pos)
    const count = u32(start)
    check(count > 0 && count <= 20)
    return Array.from({ length: count }, (_, i) => read(target(start + 4 + 4 * i)))
  }
  function arg(pos) {
    const kind = field(pos, 0)
    const index = field(pos, 1)
    return [kind ? bytes[pos + kind] : 0, index ? u32(pos + index) : 0]
  }
  function entry(pos, read) {
    check(field(pos, 0) === 4 && field(pos, 1) === 8)
    const start = target(pos + 4)
    const length = u32(start)
    check(length > 0 && length < 100)
    return { name: bytes.toString('utf8', start + 4, start + 4 + length), values: vector(pos + 8, read) }
  }
  return vector(40, pos => entry(pos, type => entry(type, arg)))
}

export function orderKernelTypes(bytes) {
  // Resolver vtable sharing changes the prefix size. Only normalize observed layouts
  // of the pinned graph, then require the exact approved full digest below.
  const padding = bytes.length - 118090752
  check((padding === 0 || padding === 8) && bytes.toString('ascii', 4, 8) === 'ORTM')
  const sourceGraph = graphStart + padding
  check(createHash('sha256').update(bytes.subarray(sourceGraph)).digest('hex') === graphHash)
  const operators = readResolver(bytes)
  if (padding) {
    // Model and version point forward into the graph. The resolver table
    // uses a signed displacement to its shared vtable.
    bytes.writeUInt32LE(bytes.readUInt32LE(28) - padding, 28)
    bytes.writeUInt32LE(bytes.readUInt32LE(32) - padding, 32)
    bytes.writeInt32LE(bytes.readInt32LE(36) + padding, 36)
    bytes.copyWithin(graphStart, sourceGraph)
    bytes = bytes.subarray(0, 118090752)
  }
  check(operators.length === operatorOrder.length)
  const out = Buffer.alloc(graphStart)
  const layouts = new Map()
  const strings = new Map()
  let cursor = graphStart
  function push(value) {
    cursor -= 4 + cursor % 4
    out.writeInt32LE(value, cursor)
    return cursor
  }
  function relative(pos) {
    return push(pos - cursor + cursor % 4 + 4)
  }
  function vector(positions) {
    for (const pos of positions.toReversed())
      relative(pos)
    return push(positions.length)
  }
  function name(text) {
    if (strings.has(text))
      return strings.get(text)
    const value = Buffer.from(text)
    cursor -= Math.ceil((value.length + 1) / 4) * 4
    value.copy(out, cursor)
    strings.set(text, push(value.length))
    return cursor
  }
  function argument([kind, index]) {
    check(kind <= 1 && index <= 16)
    const key = kind + 2 * Number(index !== 0)
    if (index)
      push(index)
    if (kind)
      push(kind << 24)
    const table = push(0)
    if (!layouts.has(key)) {
      const fields = [index ? 8 : kind ? 6 : 4, 4 + (index ? 4 : 0) + kind * 4]
      if (index || kind)
        fields.push(kind ? 7 : 0)
      if (index)
        fields.push(kind ? 8 : 4)
      cursor -= 2 * fields.length
      fields.forEach((value, i) => out.writeUInt16LE(value, cursor + 2 * i))
      layouts.set(key, cursor)
    }
    out.writeInt32LE(table - layouts.get(key), table)
    return table
  }
  function entry(label, items) {
    relative(items)
    relative(label)
    // The graph already contains the shared two-field FlatBuffers table layout.
    return push(cursor - 4 - 118090240)
  }
  const offsets = []
  for (const i of operatorOrder.toReversed()) {
    const op = operators[i]
    const types = []
    const order = typeOrder.get(i) ?? op.values.map((_, j) => j)
    check(order.length === op.values.length)
    for (const j of order.toReversed()) {
      const type = op.values[j]
      const args = vector(type.values.map(argument))
      types[j] = entry(name(type.name), args)
    }
    offsets[i] = entry(name(op.name), vector(types))
  }
  check(vector(offsets) === 44)
  out.copy(bytes, 44, 44)
  check(createHash('sha256').update(bytes).digest('hex') === '18abd12fa1c84f01909ee1b00a8d2c6abaf370a992f1b0e97b7bf515d9d365e0')
  return bytes
}
