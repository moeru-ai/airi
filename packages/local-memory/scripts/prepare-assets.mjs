import process from 'node:process'

import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

// eslint-disable-next-line no-restricted-syntax -- Node strips TypeScript in this standalone script.
import { inputs } from './e5-inputs.ts'
// eslint-disable-next-line no-restricted-syntax -- Node runs this ESM script directly without a bundler.
import { orderKernelTypes } from './order-kernel-types.mjs'

async function verify(path, expected) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path))
    hash.update(chunk)
  if (hash.digest('hex') !== expected)
    throw new Error('memory-asset-mismatch')
}

async function prepare() {
  if (process.argv.length !== 6 || process.versions.node !== '26.12.1' || process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error('expected-windows-node-26-and-four-paths')
  const [model, tokenizer, runtime, destination] = process.argv.slice(2).map(value => resolve(value))
  const approved = model.endsWith('.ort')
  const expected = '18abd12fa1c84f01909ee1b00a8d2c6abaf370a992f1b0e97b7bf515d9d365e0'
  await verify(model, approved ? expected : inputs.model.sha)
  await verify(tokenizer, inputs.tokenizer.sha)
  const manifest = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8'))
  if (manifest.name !== 'onnxruntime-node' || manifest.version !== '1.27.0')
    throw new Error('unqualified-embedding-runtime')
  // eslint-disable-next-line no-restricted-syntax -- Node loads this source directly without a bundler.
  const { compileCompactUnigramFile } = await import('../src/compact-unigram-tokenizer.ts')
  const ort = createRequire(import.meta.url)(join(runtime, 'dist', 'index.js'))
  mkdirSync(destination)
  const binary = join(destination, 'pending.ort')
  const vocabulary = join(destination, 'pending.utok')
  compileCompactUnigramFile(tokenizer, vocabulary)
  await verify(vocabulary, '06d49a51b3b55021334248a9ba26a2c3f35e41c4820827899e84ce1bdd0fb337')
  if (approved) {
    copyFileSync(model, binary)
  }
  else {
    const session = await ort.InferenceSession.create(model, {
      executionProviders: [{ name: 'cpu', useArena: false }],
      enableCpuMemArena: false,
      enableMemPattern: false,
      intraOpNumThreads: 4,
      interOpNumThreads: 1,
      executionMode: 'sequential',
      graphOptimizationLevel: 'all',
      optimizedModelFilePath: binary,
      extra: { session: { save_model_format: 'ORT' } },
    })
    await session.release()
    writeFileSync(binary, orderKernelTypes(readFileSync(binary)))
  }
  await verify(binary, expected)
  renameSync(binary, join(destination, 'e5-small.ort'))
  renameSync(vocabulary, join(destination, 'e5-small.utok'))
}

void prepare().catch(() => {
  process.stderr.write('Local memory preparation failed. Check source versions and hashes. Keep the installation disabled.\n')
  process.exitCode = 1
})
