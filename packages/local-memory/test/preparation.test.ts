import process from 'node:process'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { orderKernelTypes } from '../scripts/order-kernel-types'
import { CompactUnigramTokenizer } from '../src/compact-unigram-tokenizer'
import { openEmbedder } from '../src/embedding'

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
  const padded = Buffer.concat([model.subarray(0, 2220), Buffer.alloc(8), model.subarray(2220)])
  for (const offset of [28, 32])
    padded.writeUInt32LE(model.readUInt32LE(offset) + 8, offset)
  for (let offset = 36; offset < 2220; offset += 4) {
    if (offset === 36 || offset - model.readInt32LE(offset) === 225544)
      padded.writeInt32LE(model.readInt32LE(offset) - 8, offset)
  }
  expect(createHash('sha256').update(orderKernelTypes(padded)).digest('hex')).toBe(expected)
  model[model.length - 1] ^= 1
  expect(() => orderKernelTypes(model)).toThrow('unexpected-ort-kernel-layout')
})

it.runIf(root)('keeps EOS at the overflow boundary and retrieves a multilingual paraphrase offline', async () => {
  if (!root)
    throw new Error('Expected local assets')
  const tokenizer = join(root, 'assets', 'e5-small.utok')
  const encoder = new CompactUnigramTokenizer(readFileSync(tokenizer))
  const ids = encoder.encodeSingle(`${'memory latency budget '.repeat(180)}tail token check`, 512)
  expect(ids).toHaveLength(512)
  expect(ids.at(-1)).toBe(2)
  const engine = await openEmbedder({
    tokenizer,
    model: join(root, 'assets', 'e5-small.ort'),
    runtime: join(root, 'node_modules', 'onnxruntime-node'),
  }, () => {})
  try {
    const query = await engine.embed('What do I drink with breakfast?', 'query')
    expect(query).toHaveLength(384)
    expect(Math.hypot(...query)).toBeCloseTo(1, 5)
    const score = async (text: string) => {
      const vector = await engine.embed(text, 'passage')
      return vector.reduce((sum, value, index) => sum + value * query[index], 0)
    }
    expect(await score('Por la mañana desayuno con té de jengibre.')).toBeGreaterThan(await score('Mi bicicleta es de color violeta.'))
  }
  finally {
    await engine.close()
  }
})
