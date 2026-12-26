import type { ProgressInfo } from '@xsai-transformers/shared/types'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { listKokoroVoices, loadKokoroModel, synthesizeKokoroSpeech } from './kokoro-runtime'

const mocks = vi.hoisted(() => {
  const defaultAdapter = {
    state: 'idle' as string,
    manifest: null as { quantization: string, device: string } | null,
    loadModel: vi.fn(),
    generate: vi.fn(),
    getVoices: vi.fn(),
  }
  return {
    adapter: defaultAdapter,
    currentAdapter: defaultAdapter,
    webgpu: {
      supported: true,
      fp16Supported: true,
    },
  }
})

vi.mock('@proj-airi/stage-shared/webgpu', () => ({
  getCachedWebGPUCapabilities: () => mocks.webgpu,
}))

vi.mock('./adapters/kokoro', () => ({
  getKokoroAdapter: async () => mocks.currentAdapter,
}))

function markLoaded(quantization: string, device: string) {
  mocks.adapter.state = 'ready'
  mocks.adapter.manifest = { quantization, device }
}

describe('kokoro runtime boundary', () => {
  afterEach(() => {
    mocks.currentAdapter = mocks.adapter
    mocks.adapter.state = 'idle'
    mocks.adapter.manifest = null
    mocks.webgpu.supported = true
    mocks.webgpu.fp16Supported = true
    vi.clearAllMocks()
  })

  it('switches backends for models that share a quantization', async () => {
    markLoaded('fp32', 'webgpu')
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))

    await loadKokoroModel('fp32')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'wasm', { onProgress: expect.any(Function) })

    await loadKokoroModel('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.loadModel).toHaveBeenLastCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })
  })

  it('reuses a pinned WebGPU-to-WASM fallback and invalidates it after an external load', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string) => markLoaded(quantization, 'wasm'))

    await loadKokoroModel('fp32-webgpu')
    await loadKokoroModel('fp32')
    await loadKokoroModel('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)

    // Simulate a direct adapter load outside the runtime producing a new manifest object.
    markLoaded('fp32', 'wasm')
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))

    await loadKokoroModel('fp32-webgpu')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.loadModel).toHaveBeenLastCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'webgpu' })
  })

  it('deduplicates concurrent loads across loadKokoroModel, listKokoroVoices, and synthesizeKokoroSpeech', async () => {
    let resolveLoad!: () => void
    const deferred = new Promise<void>(resolve => (resolveLoad = resolve))
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => {
      mocks.adapter.state = 'loading'
      await deferred
      markLoaded(quantization, device)
    })
    mocks.adapter.getVoices.mockReturnValue({
      af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' },
    })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const loadA = loadKokoroModel('fp32-webgpu')
    const loadB = loadKokoroModel('fp32-webgpu')
    const voicesPromise = listKokoroVoices('fp32-webgpu')
    const speechPromise = synthesizeKokoroSpeech('fp32-webgpu', 'Hello', 'af_heart')

    await Promise.resolve()
    resolveLoad()

    const [, , voices, buffer] = await Promise.all([loadA, loadB, voicesPromise, speechPromise])

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('fp32', 'webgpu', { onProgress: expect.any(Function) })
    expect(voices).toHaveLength(1)
    expect(buffer.byteLength).toBe(8)
  })

  it('serializes model switches so waiting callers share one new load', async () => {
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
    mocks.adapter.getVoices.mockReturnValue({
      af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' },
    })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(8))

    const webGpuPromise = loadKokoroModel('fp32-webgpu')
    const wasmLoadPromise = loadKokoroModel('fp32')
    const voicesPromise = listKokoroVoices('fp32')
    const speechPromise = synthesizeKokoroSpeech('fp32', 'Hello', 'af_heart')

    await Promise.resolve()
    resolveWebGpu()
    await Promise.all([webGpuPromise, wasmLoadPromise, voicesPromise, speechPromise])

    const wasmCalls = mocks.adapter.loadModel.mock.calls.filter(([, device]) => device === 'wasm')
    expect(wasmCalls).toHaveLength(1)
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'wasm' })
  })

  it('does not trigger a redundant reload when a same-model joiner overlaps with a queued model switch', async () => {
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

    const webGpuStarter = loadKokoroModel('fp32-webgpu')
    const webGpuJoiner = loadKokoroModel('fp32-webgpu')
    const wasmSwitcher = loadKokoroModel('fp32')

    await Promise.resolve()
    resolveWebGpu()
    await Promise.all([webGpuStarter, webGpuJoiner, wasmSwitcher])

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.loadModel).toHaveBeenNthCalledWith(1, 'fp32', 'webgpu', { onProgress: expect.any(Function) })
    expect(mocks.adapter.loadModel).toHaveBeenNthCalledWith(2, 'fp32', 'wasm', { onProgress: expect.any(Function) })
    expect(mocks.adapter.manifest).toEqual({ quantization: 'fp32', device: 'wasm' })
  })

  it('cleans up progress subscriber and cancels adapter when aborted synchronously in startup onProgress', async () => {
    let emitProgress!: (progress: { phase: 'download', percent: number }) => void
    let adapterSignal: AbortSignal | undefined
    const controller = new AbortController()
    const received: ProgressInfo[] = []

    mocks.adapter.loadModel.mockImplementation((
      _q: string,
      _d: string,
      options?: { onProgress?: (progress: { phase: 'download', percent: number }) => void, signal?: AbortSignal },
    ) => {
      emitProgress = options!.onProgress!
      adapterSignal = options?.signal
      emitProgress({ phase: 'download', percent: 10 })
      return new Promise<void>((_resolve, reject) => {
        if (options?.signal?.aborted) {
          reject(options.signal.reason)
          return
        }
        options?.signal?.addEventListener('abort', () => reject(options.signal!.reason))
      })
    })

    const loadPromise = loadKokoroModel('q8', {
      signal: controller.signal,
      onProgress: (info) => {
        received.push(info)
        controller.abort('stop on first progress')
      },
    })

    await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapterSignal?.aborted).toBe(true)

    // Subsequent progress events must not invoke the unsubscribed callback.
    emitProgress({ phase: 'download', percent: 50 })
    expect(received).toHaveLength(1)
  })

  it('cancels the underlying load when the sole caller aborts without an unhandled rejection', async () => {
    let adapterSignal: AbortSignal | undefined
    mocks.adapter.loadModel.mockImplementation(async (_q: string, _d: string, options?: { signal?: AbortSignal }) => {
      adapterSignal = options?.signal
      mocks.adapter.state = 'loading'
      await new Promise<void>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    })

    const controller = new AbortController()
    const loadPromise = loadKokoroModel('q8', { signal: controller.signal })

    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))
    expect(mocks.adapter.loadModel).toHaveBeenCalledWith('q8', 'wasm', { onProgress: expect.any(Function), signal: expect.any(AbortSignal) })

    controller.abort('cancel preload')

    await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapterSignal?.aborted).toBe(true)
  })

  it('normalizes plain Error abort reasons from preload cancellation to AbortError', async () => {
    let adapterSignal: AbortSignal | undefined
    mocks.adapter.loadModel.mockImplementation(async (_q: string, _d: string, options?: { signal?: AbortSignal }) => {
      adapterSignal = options?.signal
      mocks.adapter.state = 'loading'
      await new Promise<void>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(options.signal!.reason)
        })
      })
    })

    const controller = new AbortController()
    const loadPromise = loadKokoroModel('q8', { signal: controller.signal })

    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))

    controller.abort(new Error('Preload cancelled'))

    await expect(loadPromise).rejects.toMatchObject({ name: 'AbortError', message: 'Preload cancelled' })
    expect(adapterSignal?.aborted).toBe(true)
    expect((adapterSignal?.reason as Error)?.name).toBe('AbortError')
  })

  it('isolates caller aborts when another active waiter shares the same load', async () => {
    let resolveLoad!: () => void
    let adapterSignal: AbortSignal | undefined
    const deferred = new Promise<void>(resolve => (resolveLoad = resolve))
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string, options?: { signal?: AbortSignal }) => {
      adapterSignal = options?.signal
      mocks.adapter.state = 'loading'
      await deferred
      markLoaded(quantization, device)
    })
    mocks.adapter.getVoices.mockReturnValue({
      af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' },
    })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(12))

    const preloadController = new AbortController()
    const preloadPromise = loadKokoroModel('fp32-webgpu', { signal: preloadController.signal })
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))

    const speechPromise = synthesizeKokoroSpeech('fp32-webgpu', 'Hello', 'af_heart')
    await Promise.resolve()

    preloadController.abort('preload cancelled')
    await expect(preloadPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapterSignal?.aborted).toBe(false)

    resolveLoad()
    const audio = await speechPromise

    expect(audio.byteLength).toBe(12)
    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
  })

  it('starts a fresh load if a new caller arrives while an aborted load is tearing down', async () => {
    let finishAbortedLoad!: () => void
    let callCount = 0
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string, options?: { signal?: AbortSignal }) => {
      callCount++
      if (callCount === 1) {
        mocks.adapter.state = 'loading'
        await new Promise<void>((_resolve, reject) => {
          finishAbortedLoad = () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          }
          expect(options?.signal).toBeDefined()
        })
        return
      }
      markLoaded(quantization, device)
    })

    const controller = new AbortController()
    const firstLoad = loadKokoroModel('q8', { signal: controller.signal })
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))

    controller.abort('cancel first')
    await expect(firstLoad).rejects.toMatchObject({ name: 'AbortError' })

    const secondLoad = loadKokoroModel('q8')
    await Promise.resolve()
    finishAbortedLoad()
    await secondLoad

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.manifest).toEqual({ quantization: 'q8', device: 'wasm' })
  })

  it('cleans up pending state when adapter.loadModel throws synchronously', async () => {
    mocks.adapter.loadModel.mockImplementationOnce(() => {
      throw new Error('sync load failure')
    })

    await expect(loadKokoroModel('q8')).rejects.toThrow('sync load failure')

    mocks.adapter.loadModel.mockImplementationOnce(async (quantization: string, device: string) => markLoaded(quantization, device))
    await loadKokoroModel('q8')

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(2)
    expect(mocks.adapter.manifest).toEqual({ quantization: 'q8', device: 'wasm' })
  })

  it('forwards normalized progress updates to all callers sharing a load', async () => {
    let emitProgress!: (progress: { phase: 'download', percent: number, file?: string, loaded?: number, total?: number }) => void
    let resolveLoad!: () => void
    const deferred = new Promise<void>(resolve => (resolveLoad = resolve))
    mocks.adapter.loadModel.mockImplementation(async (
      quantization: string,
      device: string,
      options?: { onProgress?: (progress: { phase: 'download', percent: number, file?: string, loaded?: number, total?: number }) => void },
    ) => {
      emitProgress = options!.onProgress!
      mocks.adapter.state = 'loading'
      await deferred
      markLoaded(quantization, device)
    })

    const eventsA: ProgressInfo[] = []
    const eventsB: ProgressInfo[] = []
    const loadA = loadKokoroModel('fp32', { onProgress: info => eventsA.push(info) })
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))
    const loadB = loadKokoroModel('fp32', { onProgress: info => eventsB.push(info) })
    await Promise.resolve()

    emitProgress({ phase: 'download', percent: 42, file: 'model.onnx', loaded: 420, total: 1000 })
    resolveLoad()
    await Promise.all([loadA, loadB])

    expect(eventsA).toEqual([{
      name: 'model.onnx',
      file: 'model.onnx',
      progress: 42,
      status: 'progress',
      loaded: 420,
      total: 1000,
    }])
    expect(eventsB).toEqual(eventsA)
  })

  it('rejects unknown voices during synthesis and normalizes voice catalog entries', async () => {
    mocks.adapter.loadModel.mockImplementation(async (quantization: string, device: string) => markLoaded(quantization, device))
    mocks.adapter.getVoices.mockReturnValue({
      af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' },
      custom_voice: { name: 'Custom', language: 'xx-custom', gender: 'Neutral' },
    })
    mocks.adapter.generate.mockResolvedValue(new ArrayBuffer(4))

    await expect(synthesizeKokoroSpeech('q8', 'Hello', 'missing_voice')).rejects.toThrow('Unknown Kokoro voice: missing_voice')

    const voices = await listKokoroVoices('q8')
    expect(voices).toEqual([
      {
        id: 'af_heart',
        name: 'Heart (Female, English)',
        language: { code: 'en-US', title: 'English (US)' },
        gender: 'female',
      },
      {
        id: 'custom_voice',
        name: 'Custom (Neutral, xx-custom)',
        language: { code: 'xx-custom', title: 'xx-custom' },
        gender: 'neutral',
      },
    ])
  })

  it('rejects immediately when passed an already-aborted signal or unsupported WebGPU model', async () => {
    const controller = new AbortController()
    controller.abort('already aborted')

    await expect(loadKokoroModel('q8', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.adapter.loadModel).not.toHaveBeenCalled()

    mocks.webgpu.supported = false
    await expect(loadKokoroModel('fp32-webgpu')).rejects.toThrow('WebGPU is required for this model')
  })

  it('forwards progress to a late joiner when the first caller passed no onProgress', async () => {
    let emitProgress!: (progress: { phase: 'download', percent: number }) => void
    let finish!: () => void
    mocks.adapter.loadModel.mockImplementation((quantization: string, device: string, options?: { onProgress?: typeof emitProgress }) => {
      emitProgress = options!.onProgress!
      return new Promise<void>((resolve) => {
        finish = () => {
          markLoaded(quantization, device)
          resolve()
        }
      })
    })
    const received: ProgressInfo[] = []

    const first = loadKokoroModel('q8')
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))
    const second = loadKokoroModel('q8', { onProgress: info => received.push(info) })
    await Promise.resolve()
    emitProgress({ phase: 'download', percent: 40 })
    finish()
    await Promise.all([first, second])

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ status: 'progress', progress: 40 })
  })

  it('reacquires the replacement singleton after a failed queued load', async () => {
    let rejectFirst!: (error: Error) => void
    const replacementAdapter = {
      state: 'idle' as string,
      manifest: null as { quantization: string, device: string } | null,
      loadModel: vi.fn(async (quantization: string, device: string) => {
        replacementAdapter.state = 'ready'
        replacementAdapter.manifest = { quantization, device }
      }),
      generate: vi.fn(),
      getVoices: vi.fn(),
    }

    mocks.adapter.loadModel.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      mocks.adapter.state = 'loading'
      rejectFirst = reject
    }))

    const first = loadKokoroModel('fp32-webgpu')
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))

    const second = loadKokoroModel('q8')
    await Promise.resolve()

    mocks.adapter.state = 'error'
    mocks.currentAdapter = replacementAdapter
    rejectFirst(new Error('worker crashed'))

    await expect(first).rejects.toThrow('worker crashed')
    await second

    expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1)
    expect(replacementAdapter.loadModel).toHaveBeenCalledTimes(1)
    expect(replacementAdapter.loadModel).toHaveBeenCalledWith('q8', 'wasm', { onProgress: expect.any(Function) })
  })

  it('does not generate with another model when a queued switch runs after a shared load', async () => {
    let resolveInitialLoad!: () => void
    let resolveSwitchLoad: (() => void) | undefined
    const observedManifests: Array<{ quantization: string, device: string } | null> = []

    mocks.adapter.loadModel
      .mockImplementationOnce((quantization: string, device: string) => {
        mocks.adapter.state = 'loading'
        return new Promise<void>((resolve) => {
          resolveInitialLoad = () => {
            markLoaded(quantization, device)
            resolve()
          }
        })
      })
      .mockImplementationOnce((quantization: string, device: string) => {
        mocks.adapter.state = 'loading'
        return new Promise<void>((resolve) => {
          resolveSwitchLoad = () => {
            markLoaded(quantization, device)
            resolve()
          }
        })
      })
      .mockImplementation(async (quantization: string, device: string) => {
        markLoaded(quantization, device)
      })

    mocks.adapter.getVoices.mockReturnValue({
      af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' },
    })
    mocks.adapter.generate.mockImplementation(async () => {
      observedManifests.push(mocks.adapter.manifest)
      return new ArrayBuffer(8)
    })

    const initialLoad = loadKokoroModel('q8')
    await vi.waitFor(() => expect(mocks.adapter.loadModel).toHaveBeenCalledTimes(1))

    // Queue a model switch before speech joins the in-flight q8 load.
    const switchLoad = loadKokoroModel('fp32')
    const speech = synthesizeKokoroSpeech('q8', 'hello', 'af_heart')
    await Promise.resolve()

    resolveInitialLoad()
    await initialLoad
    await vi.waitFor(() => {
      if (resolveSwitchLoad)
        resolveSwitchLoad()
      expect(observedManifests).toHaveLength(1)
    })

    await Promise.all([switchLoad, speech])
    expect(observedManifests).toEqual([{ quantization: 'q8', device: 'wasm' }])
  })
})
