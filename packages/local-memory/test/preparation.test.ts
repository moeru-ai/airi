import process from 'node:process'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { orderKernelTypes } from '../scripts/order-kernel-types'

it('rejects an unrelated ORT file before reading any offsets', () => {
  expect(() => orderKernelTypes(Buffer.from('ORTM'))).toThrow('unexpected-ort-kernel-layout')
})

const root = process.env.LOCAL_MEMORY_ASSETS

it.runIf(root)('rebuilds the approved resolver and refuses changes to the graph', () => {
  if (!root)
    throw new Error('Expected local assets')
  const model = readFileSync(join(root, 'assets', 'e5-small.ort'))
  const expected = createHash('sha256').update(model).digest('hex')
  expect(createHash('sha256').update(orderKernelTypes(model)).digest('hex')).toBe(expected)
  // Insert the observed padding before the graph and move the shared vtable.
  const padded = Buffer.concat([model.subarray(0, 2604), Buffer.alloc(8), model.subarray(2604)])
  for (const offset of [28, 32])
    padded.writeUInt32LE(model.readUInt32LE(offset) + 8, offset)
  for (let offset = 36; offset < 2604; offset += 4) {
    if (offset === 36 || offset - model.readInt32LE(offset) === 118090240)
      padded.writeInt32LE(model.readInt32LE(offset) - 8, offset)
  }
  expect(createHash('sha256').update(orderKernelTypes(padded)).digest('hex')).toBe(expected)
  model[model.length - 1] ^= 1
  expect(() => orderKernelTypes(model)).toThrow('unexpected-ort-kernel-layout')
})
