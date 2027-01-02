import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

// ORT 1.27 writes the kernel type resolver in hash table iteration order.
// Only the pinned CPU graph has this layout. Never accept an alternative graph.
const graphStart = 2220
const graphHash = '92ea8423a7970fb37ac7fc17f30e1a0804e6ec8041ebb5cd4a5de6fa899c5783'
// The vectors use sorted keys. These indices specify physical storage order
// for this release, including shared type strings and deduplicated vtables.
const operatorOrder = [6, 11, 8, 16, 10, 9, 3, 12, 1, 15, 2, 13, 4, 5, 17, 7, 14, 0]
const typeOrder = new Map([
  [2, [1, 2, 0]],
  [3, [1, 0]],
  [9, [1, 0]],
  [14, [1, 0]],
  [15, [1, 0]],
  [17, [1, 2, 0]],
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
  const padding = bytes.length - 119695848
  check(([-24, -16, -8, 0, 8].includes(padding)) && bytes.toString('ascii', 4, 8) === 'ORTM')
  const sourceGraph = graphStart + padding
  check(createHash('sha256').update(bytes.subarray(sourceGraph)).digest('hex') === graphHash)
  const operators = readResolver(bytes)
  if (padding) {
    // Reserve space for private resolver vtables. Keep the graph aligned on eight bytes.
    const target = Buffer.allocUnsafe(119695848)
    bytes.copy(target, 0, 0, 44)
    bytes.copy(target, graphStart, sourceGraph)
    target.writeUInt32LE(bytes.readUInt32LE(28) - padding, 28)
    target.writeUInt32LE(bytes.readUInt32LE(32) - padding, 32)
    target.writeInt32LE(bytes.readInt32LE(36) + padding, 36)
    bytes = target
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
    return push(cursor - 4 - 225544)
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
  check(createHash('sha256').update(bytes).digest('hex') === '71194d3cbe5b9f0f555d55ad0dee259ad97192d08b12a07f31153182fa0eaa7a')
  return bytes
}
