import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerKokoroLocal } from '.'
import { loadKokoroModel } from '../../../inference/kokoro-runtime'

const mocks = vi.hoisted(() => ({
  adapter: {
    state: 'idle' as string,
    manifest: null as { quantization: string, device: string } | null,
    loadModel: vi.fn(),
    generate: vi.fn(),
    getVoices: vi.fn(),
  },
}))

vi.mock('@proj-airi/stage-shared/webgpu', () => ({
  getCachedWebGPUCapabilities: () => ({ supported: true, fp16Supported: true }),
}))

vi.mock('../../../inference/adapters/kokoro', () => ({
  getKokoroAdapter: async () => mocks.adapter,
}))

function markLoaded(quantization: string, device: string) {
  mocks.adapter.state = 'ready'
  mocks.adapter.manifest = { quantization, device }
}

async function requestSpeech(model: string) {
  const provider = await providerKokoroLocal.createProvider({ model, voiceId: 'af_heart' })
  if (!('speech' in provider))
    throw new Error('Kokoro provider does not expose speech')

  const fetchSpeech = provider.speech('kokoro-82m').fetch as typeof globalThis.fetch
  return fetchSpeech('http://kokoro-local/v1/audio/speech', {
    method: 'POST',
    body: JSON.stringify({ input: 'Hello', voice: 'af_heart' }),
  })
}

describe('kokoro local speech provider', () => {
  afterEach(() => {
    mocks.adapter.state = 'idle'
    mocks.adapter.manifest = null
    vi.clearAllMocks()
  })

  it('issue #2942: loads the configured model before generating in a window that has not loaded it', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const response = await requestSpeech('q8')

    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('q8', 'wasm', { onProgress: expect.any(Function) })
    expect(mocks.adapter.generate).toHaveBeenCalledWith('Hello', 'af_heart')
    expect(response.status).toBe(200)
  })

  it('reuses the loaded model when it matches the configured model', async () => {
    markLoaded('q8', 'wasm')
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('q8')

    expect(mocks.adapter.loadModel).not.toHaveBeenCalled()
    expect(mocks.adapter.generate).toHaveBeenCalledWith('Hello', 'af_heart')
  })

  it('reloads when the configured model differs from the loaded model', async () => {
    markLoaded('q4', 'wasm')
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('q8')

    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('q8', 'wasm', { onProgress: expect.any(Function) })
  })

  // https://github.com/moeru-ai/airi/issues/3649
  // ROOT CAUSE:
  //
  // With FP32 loaded on WebGPU, speech fetch checked only manifest.quantization
  // and skipped loading FP32 on WASM. Pinning readiness and fallback records to
  // the shared Kokoro runtime forces a reload when the requested backend differs.
  it('issue #3649: reloads FP32 on WASM instead of reusing an already-loaded WebGPU FP32 model', async () => {
    markLoaded('fp32', 'webgpu')
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('fp32')

    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'wasm', { onProgress: expect.any(Function) })
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'wasm' })
  })

  it('issue #3649: reloads FP32 on WebGPU instead of reusing an already-loaded WASM FP32 model', async () => {
    markLoaded('fp32', 'wasm')
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'webgpu' })
  })

  it('issue #3649: preserves deliberate adapter WebGPU-to-WASM fallback for the same requested model id', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string) => markLoaded(quantization, 'wasm'))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('fp32-webgpu')
    await requestSpeech('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })

    await requestSpeech('fp16-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.loadModel).toHaveBeenLastCalledWith('fp16', 'webgpu', { onProgress: expect.any(Function) })
  })

  it('issue #3649: keeps extraMethods.loadModel and listVoices synchronized with speech fetch', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' } })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const provider = await providerKokoroLocal.createProvider({ model: 'fp32-webgpu', voiceId: '' })
    await providerKokoroLocal.extraMethods!.loadModel!({ model: 'fp32-webgpu', voiceId: '' }, provider)
    await providerKokoroLocal.extraMethods!.listVoices!({ model: 'fp32-webgpu', voiceId: '' }, provider)
    await requestSpeech('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })

    await requestSpeech('fp32')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.loadModel).toHaveBeenLastCalledWith('fp32', 'wasm', { onProgress: expect.any(Function) })
  })

  it('reloads when adapter state is not ready or running despite a previous manifest', async () => {
    mocks.adapter.state = 'error'
    mocks.adapter.manifest = { quantization: 'fp32', device: 'wasm' }
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('fp32')

    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'wasm', { onProgress: expect.any(Function) })
  })

  it('waits for an in-flight load before listing voices instead of returning early', async () => {
    mocks.adapter.state = 'loading'
    mocks.adapter.getVoices.mockImplementation(() => {
      if (mocks.adapter.state !== 'ready')
        throw new Error('Model not loaded. Call loadModel() first.')
      return { af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' } }
    })
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))

    const provider = await providerKokoroLocal.createProvider({ model: 'fp32', voiceId: '' })
    const voices = await providerKokoroLocal.extraMethods!.listVoices!({ model: 'fp32', voiceId: '' }, provider)

    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'wasm', { onProgress: expect.any(Function) })
    expect(voices).toHaveLength(1)
    expect(voices[0].id).toBe('af_heart')
  })

  it('shares an in-flight provider load with concurrent listVoices calls for the same model', async () => {
    let resolveLoad!: () => void
    const deferredLoad = new Promise<void>(resolve => (resolveLoad = resolve))
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => {
      mocks.adapter.state = 'loading'
      await deferredLoad
      markLoaded(quantization, device)
    })
    mocks.adapter.getVoices.mockImplementation(() => {
      if (mocks.adapter.state !== 'ready')
        throw new Error('Model not loaded. Call loadModel() first.')
      return { af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' } }
    })

    const provider = await providerKokoroLocal.createProvider({ model: 'fp32', voiceId: '' })
    const loadPromise = providerKokoroLocal.extraMethods!.loadModel!({ model: 'fp32', voiceId: '' }, provider)
    const voicesPromise = providerKokoroLocal.extraMethods!.listVoices!({ model: 'fp32', voiceId: '' }, provider)

    await Promise.resolve()
    resolveLoad()
    await loadPromise
    const voices = await voicesPromise

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(voices).toHaveLength(1)
    expect(voices[0].id).toBe('af_heart')
  })

  it('does not reuse a WASM load made outside the provider as a WebGPU fallback', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string) => markLoaded(quantization, 'wasm'))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('fp32-webgpu')
    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)

    // Startup preload loads WASM directly on the adapter, bypassing the provider.
    markLoaded('fp32', 'wasm')

    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    await requestSpeech('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.loadModel).toHaveBeenLastCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'webgpu' })
  })

  it('shares a single WASM load between listVoices and speech that wait on a pending WebGPU load', async () => {
    let resolveWebGpu!: () => void
    const webGpuLoad = new Promise<void>(resolve => (resolveWebGpu = resolve))
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => {
      mocks.adapter.state = 'loading'
      if (device === 'webgpu')
        await webGpuLoad
      else
        await Promise.resolve()
      markLoaded(quantization, device)
    })
    mocks.adapter.getVoices.mockReturnValue({ af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' } })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const provider = await providerKokoroLocal.createProvider({ model: 'fp32-webgpu', voiceId: '' })
    const webGpuPromise = providerKokoroLocal.extraMethods!.loadModel!({ model: 'fp32-webgpu', voiceId: '' }, provider)
    const voicesPromise = providerKokoroLocal.extraMethods!.listVoices!({ model: 'fp32', voiceId: '' }, provider)
    const speechPromise = requestSpeech('fp32')

    await Promise.resolve()
    resolveWebGpu()
    await webGpuPromise
    await Promise.all([voicesPromise, speechPromise])

    const wasmLoads = mocks.adapter.loadModel.mock.calls.filter(([, device]) => device === 'wasm')
    expect(wasmLoads).toHaveLength(1)
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'wasm' })
  })

  it('keeps the WebGPU fallback record when a device-matching request for the same quantization runs in between', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string) => markLoaded(quantization, 'wasm'))
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    await requestSpeech('fp32-webgpu')
    await requestSpeech('fp32')
    await requestSpeech('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent extraMethods.loadModel and speech calls for the same model', async () => {
    let resolveLoad!: () => void
    const deferredLoad = new Promise<void>(resolve => (resolveLoad = resolve))
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => {
      mocks.adapter.state = 'loading'
      await deferredLoad
      markLoaded(quantization, device)
    })
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const provider = await providerKokoroLocal.createProvider({ model: 'fp32-webgpu', voiceId: '' })
    const speechPromise = requestSpeech('fp32-webgpu')
    const loadPromise = providerKokoroLocal.extraMethods!.loadModel!({ model: 'fp32-webgpu', voiceId: '' }, provider)

    await Promise.resolve()
    resolveLoad()
    await Promise.all([speechPromise, loadPromise])

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)

    // Calling loadModel again for the already-ready model reuses it.
    await providerKokoroLocal.extraMethods!.loadModel!({ model: 'fp32-webgpu', voiceId: '' }, provider)
    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
  })

  it('shares a startup preload fallback and isolates preload abort from waiting speech calls', async () => {
    let resolveLoad!: () => void
    const deferredLoad = new Promise<void>(resolve => (resolveLoad = resolve))
    mocks.adapter.loadModel.mockImplementation(async (quantization: string) => {
      mocks.adapter.state = 'loading'
      await deferredLoad
      markLoaded(quantization, 'wasm')
    })
    mocks.adapter.getVoices.mockReturnValue({ af_heart: {} })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const preloadController = new AbortController()
    const preloadPromise = loadKokoroModel('fp32-webgpu', { signal: preloadController.signal })
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))

    const speechPromise = requestSpeech('fp32-webgpu')
    await Promise.resolve()

    preloadController.abort('preload cancelled')
    await expect(preloadPromise).rejects.toMatchObject({ name: 'AbortError' })

    resolveLoad()
    const response = await speechPromise

    expect(response.status).toBe(200)
    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)

    // Subsequent speech reuses the fallback recorded by the shared preload.
    await requestSpeech('fp32-webgpu')
    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
  })
})
