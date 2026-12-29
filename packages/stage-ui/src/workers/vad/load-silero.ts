import { AutoModel, env, PretrainedConfig } from '@huggingface/transformers'

/** Load the detector and its matching ONNX runtime from the Steam installation. */
export function loadSilero() {
  const bundled = import.meta.env.VITE_DISTRIBUTION === 'steam'
  if (bundled) {
    env.allowLocalModels = true
    env.allowRemoteModels = false
    env.useBrowserCache = false
    env.localModelPath = 'airi-sherpaw://assets/'
    // A directory URL also fetches the loader from the CDN. Keep the JS loader embedded in the worker.
    if (env.backends.onnx.wasm)
      env.backends.onnx.wasm.wasmPaths = { wasm: 'airi-sherpaw://assets/ort-wasm-simd-threaded.jsep.wasm' }
  }
  return AutoModel.from_pretrained('onnx-community/silero-vad', {
    config: new PretrainedConfig({ model_type: 'custom' }),
    dtype: 'fp32',
    local_files_only: bundled,
  })
}
