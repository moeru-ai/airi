import process from 'node:process'

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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

async function exportEncoder(source, graph) {
  const python = join(dirname(graph), 'builder', 'Scripts', 'python.exe')
  const requirements = join(import.meta.dirname, 'e5-requirements.txt')
  const options = { stdio: 'inherit' }
  execFileSync('uv', ['venv', '--no-project', '--python', '3.11.9', dirname(dirname(python))], options)
  execFileSync('uv', [
    'pip',
    'sync',
    '--python',
    python,
    '--require-hashes',
    '--only-binary',
    ':all:',
    requirements,
  ], options)
  execFileSync(python, ['-I', join(import.meta.dirname, 'export-e5.py'), dirname(source), graph], options)
  await verify(graph, '786836c297712527af4ca77f3166297f24f82b63a8250c1af7e88c0c06effe98')
}

async function prepare() {
  if (process.argv.length !== 6 || process.versions.node !== '26.12.1' || process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error('expected-windows-node-26-and-four-paths')
  const [model, tokenizer, runtime, destination] = process.argv.slice(2).map(value => resolve(value))
  const approved = model.endsWith('.ort')
  const expected = '71194d3cbe5b9f0f555d55ad0dee259ad97192d08b12a07f31153182fa0eaa7a'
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
    const scratch = mkdtempSync(join(tmpdir(), 'airi-e5-'))
    try {
      const graph = join(scratch, 'encoder.onnx')
      await exportEncoder(model, graph)
      const session = await ort.InferenceSession.create(graph, {
        executionProviders: [{ name: 'cpu', useArena: false }],
        enableCpuMemArena: false,
        enableMemPattern: false,
        intraOpNumThreads: 4,
        interOpNumThreads: 1,
        executionMode: 'sequential',
        graphOptimizationLevel: 'extended',
        optimizedModelFilePath: binary,
        extra: { session: { save_model_format: 'ORT' } },
      })
      await session.release()
    }
    finally {
      rmSync(scratch, { recursive: true, force: true })
    }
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
