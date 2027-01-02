import type { Buffer } from 'node:buffer'

import type { Embedder } from './vectors'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { CompactUnigramTokenizer } from './compact-unigram-tokenizer'
import { openMappedModel } from './mapped-model'
import { dimensions } from './vectors'

export interface Assets {
  runtime: string
  model: string
  tokenizer: string
}

interface Tensor {
  data: Float32Array
  dims: readonly number[]
  dispose: () => void
}

interface Session {
  inputNames: string[]
  outputNames: string[]
  run: (feeds: Record<string, unknown>, names: string[]) => Promise<Record<string, Tensor>>
  release: () => Promise<void>
}

interface Ort {
  Tensor: new (type: 'int64', data: BigInt64Array, dims: readonly number[]) => { dispose: () => void }
  InferenceSession: { create: (model: Buffer, options: object) => Promise<Session> }
}

const derivedSize = 119_695_848
const derivedSha = '71194d3cbe5b9f0f555d55ad0dee259ad97192d08b12a07f31153182fa0eaa7a'
const tokenizerSha = '06d49a51b3b55021334248a9ba26a2c3f35e41c4820827899e84ce1bdd0fb337'

/** Load the verified v5 direct ORT derivative with one CPU thread per pool. */
export async function openEmbedder(assets: Assets, phase: (name: string) => void): Promise<Embedder> {
  const require = createRequire(import.meta.url)
  const application = JSON.parse(readFileSync(join(assets.runtime, 'package.json'), 'utf8'))
  if (application.name !== 'onnxruntime-node' || application.version !== '1.27.0')
    throw new Error('unqualified-embedding-runtime')
  phase('asset-verify')
  const tokenizerBytes = readFileSync(assets.tokenizer)
  if (createHash('sha256').update(tokenizerBytes).digest('hex') !== tokenizerSha)
    throw new Error('embedding-asset-mismatch')

  const ort = require(join(assets.runtime, 'dist', 'index.js')) as Ort
  phase('onnx-binding-ready')
  const tokenizer = new CompactUnigramTokenizer(tokenizerBytes)
  phase('embedding-tokenizer-ready')
  const model = process.platform === 'win32'
    ? await openMappedModel(assets.model, derivedSize, derivedSha, () => phase('model-verified'))
    : undefined
  const modelBytes = model?.bytes ?? readFileSync(assets.model)
  if (!model && createHash('sha256').update(modelBytes).digest('hex') !== derivedSha)
    throw new Error('embedding-asset-mismatch')
  phase('model-view-ready')
  let session: Session
  try {
    session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: [{ name: 'cpu', useArena: false }],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
      enableMemPattern: false,
      graphOptimizationLevel: 'disabled',
      executionMode: 'sequential',
      extra: { session: {
        use_ort_model_bytes_directly: '1',
        use_ort_model_bytes_for_initializers: '1',
        disable_prepacking: '1',
      } },
    })
  }
  catch (error) {
    model?.close()
    throw error
  }

  phase('onnx-session-ready')

  return {
    async embed(text, role) {
      phase('tokenize')
      const batch = tokenizer.encodeBatch([`${role}: ${text}`], { maxLength: 512 })
      const feeds: Record<string, { dispose: () => void }> = {}
      for (const name of session.inputNames) {
        const input = batch[name as keyof typeof batch]
        const data = input?.data ?? new BigInt64Array(batch.input_ids.data.length)
        feeds[name] = new ort.Tensor('int64', data, input?.dims ?? batch.input_ids.dims)
      }
      const output = session.outputNames.includes('last_hidden_state') ? 'last_hidden_state' : session.outputNames[0]
      let tensor: Tensor | undefined
      try {
        phase('onnx-enter')
        tensor = (await session.run(feeds, [output]))[output]
        phase('onnx-return')
        const [count, width, hidden] = tensor.dims
        if (count !== 1 || hidden !== dimensions)
          throw new Error('embedding-shape-mismatch')
        const vector = new Float32Array(hidden)
        for (let token = 0; token < width; token++) {
          if (!batch.attention_mask.data[token])
            continue
          for (let index = 0; index < hidden; index++)
            vector[index] += tensor.data[token * hidden + index]
        }
        let squares = 0
        for (const value of vector)
          squares += value * value
        if (!squares || !Number.isFinite(squares))
          throw new Error('invalid-embedding-norm')
        const inverseNorm = 1 / Math.sqrt(squares)
        for (let index = 0; index < hidden; index++)
          vector[index] *= inverseNorm
        return vector
      }
      finally {
        tensor?.dispose()
        for (const input of Object.values(feeds))
          input.dispose()
      }
    },
    async close() {
      await session.release()
      if (model)
        model.close()
      else
        modelBytes.fill(0)
    },
  }
}
