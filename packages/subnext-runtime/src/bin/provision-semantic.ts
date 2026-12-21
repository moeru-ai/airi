import process from 'node:process'

import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// These revisions and digests match the encoder embedded in the pinned Subnext crate.
// Source: https://github.com/s-b-repo/subnext/blob/89d4fc33ac0e25f04bfc054ae3fa06eaaf773ee0/scripts/semantic_encoder.py
const models = [
  { repo: 'sentence-transformers/all-MiniLM-L6-v2', revision: '321b1453a093b6ed637ddb765600dbdd288610c8', files: [
    { name: 'model.onnx', path: 'onnx/model_quint8_avx2.onnx', sha256: 'b941bf19f1f1283680f449fa6a7336bb5600bdcd5f84d10ddc5cd72218a0fd21' },
    { name: 'tokenizer.json', path: 'tokenizer.json', sha256: 'be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037' },
  ] },
  { repo: 'cross-encoder/ms-marco-MiniLM-L6-v2', revision: '233902d25c440f23af6f7d6e94d2946bac0bee0a', files: [
    { name: 'reranker.onnx', path: 'onnx/model_quint8_avx2.onnx', sha256: 'c80a8b34256ea453093d612e3ac48d3d965a0c0a48c7906709af8b8e28461bf9' },
    { name: 'reranker-tokenizer.json', path: 'tokenizer.json', sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66' },
  ] },
  { repo: 'onnx-community/roberta-base-squad2-ONNX', revision: '6d1aeed784b6386659454d3be72de76fad8b73db', files: [
    { name: 'reader.onnx', path: 'onnx/model_quantized.onnx', sha256: 'b573474247f705a1d0bd21997e690d8b7f8bc4379066fc11498bcdd08f735b6b' },
    { name: 'reader-tokenizer.json', path: 'tokenizer.json', sha256: '2bb1a22cfbe25b8e5a232b7fc4d7fc5073923b45724a5f813b00811bb6620f66' },
  ] },
  { repo: 'cross-encoder/qnli-distilroberta-base', revision: '7dd04ee0a6040c06fb381ad7edcb8585f4d937fd', files: [
    { name: 'answerability.onnx', path: 'onnx/model_quint8_avx2.onnx', sha256: '7037afc2d93bfabb15637a98f0a183eab8c3064dfd2b62d286d6f38a149cefe1' },
    { name: 'answerability-tokenizer.json', path: 'tokenizer.json', sha256: '727009a8214ddfa5af1deedf1006d4d06e8e51e54aa5f03566263d4e19bfcdce' },
  ] },
]

/**
 * Downloads only the operator-selected, pinned upstream bundle. Chat cannot select a URL or execute this entry point.
 *
 * Call stack:
 * provision -> pinned HTTPS downloads -> digest verification -> atomic model files
 */
async function provision() {
  const directory = process.argv[2]
  if (!directory || process.argv.length !== 3)
    throw new Error('Usage: provision-semantic <model-directory>')
  await mkdir(resolve(directory), { recursive: true, mode: 0o700 })
  for (const model of models) {
    for (const file of model.files) {
      const target = join(resolve(directory), file.name)
      let exists = false
      try {
        const existing = await readFile(target)
        if (createHash('sha256').update(existing).digest('hex') !== file.sha256)
          throw new Error(`Existing ${file.name} has an unexpected digest.`)
        exists = true
      }
      catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT')
          throw error
      }
      if (exists)
        continue
      const response = await fetch(`https://huggingface.co/${model.repo}/resolve/${model.revision}/${file.path}`, { signal: AbortSignal.timeout(300_000) })
      if (!response.ok || !response.body)
        throw new Error(`Download failed for ${file.name}.`)
      const temporary = `${target}.download-${process.pid}`
      const output = await open(temporary, 'wx', 0o600)
      try {
        const digest = createHash('sha256')
        let bytes = 0
        try {
          for await (const chunk of response.body) {
            bytes += chunk.byteLength
            if (bytes > 268_435_456)
              throw new Error('A semantic model exceeds the download limit.')
            digest.update(chunk)
            await output.writeFile(chunk)
          }
          await output.sync()
          if (digest.digest('hex') !== file.sha256)
            throw new Error(`Downloaded ${file.name} has an unexpected digest.`)
        }
        finally {
          await output.close()
        }
        await rename(temporary, target)
        console.info(`Verified ${file.name}.`)
      }
      catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
    }
  }
}

void provision().catch(() => {
  console.error('Semantic provisioning failed. Check the model directory, network, and pinned model bundle.')
  process.exitCode = 1
})
