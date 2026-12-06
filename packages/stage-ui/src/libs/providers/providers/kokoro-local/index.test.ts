import type { KokoroAdapter } from '../../../inference/adapters/kokoro'

import { beforeEach, describe, expect, it, vi } from 'vitest'

let currentAdapter: KokoroAdapter

vi.mock('@proj-airi/stage-shared/webgpu', () => ({
  getCachedWebGPUCapabilities: () => ({ supported: true, fp16Supported: true }),
}))

vi.mock('../../../inference/adapters/kokoro', () => ({
  getKokoroAdapter: vi.fn(async () => currentAdapter),
}))

function createFakeAdapter(
  initial: {
    state?: KokoroAdapter['state']
    manifest?: { quantization: string, device: string } | null
    loadImpl?: (quantization: string, device: string) => { quantization: string, device: string }
  } = {},
) {
  let state: KokoroAdapter['state'] = initial.state ?? 'idle'
  let manifest: { quantization: string, device: string } | null = initial.manifest ?? null
  const loads: Array<{ quantization: string, device: string }> = []
  const generated: Array<{ quantization: string, device: string } | null> = []

  const adapter: KokoroAdapter = {
    get state() {
      return state
    },
    get manifest() {
      return manifest
    },
    get deviceLossCount() {
      return 0
    },
    loadModel: vi.fn(async (quantization: string, device: string) => {
      loads.push({ quantization, device })
      manifest = initial.loadImpl ? initial.loadImpl(quantization, device) : { quantization, device }
      state = 'ready'
      return { af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' } } as any
    }),
    getVoices: vi.fn(() => ({ af_heart: { name: 'Heart', language: 'en-us', gender: 'Female' } } as any)),
    generate: vi.fn(async () => {
      generated.push(manifest ? { ...manifest } : null)
      return new ArrayBuffer(0)
    }),
    terminate: vi.fn(() => {
      state = 'terminated'
    }),
  }

  return {
    adapter,
    loads,
    generated,
    setState(next: KokoroAdapter['state']) {
      state = next
    },
    setManifest(next: { quantization: string, device: string } | null) {
      manifest = next
    },
  }
}

async function fetchSpeech(model: string) {
  const { providerKokoroLocal } = await import('./index')
  const instance = await providerKokoroLocal.createProvider({ model, voiceId: 'af_heart' } as any) as {
    speech: () => { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }
  }
  return instance.speech().fetch('http://kokoro-local/v1/audio/speech', {
    body: JSON.stringify({ input: 'Hello', voice: 'af_heart' }),
  })
}

describe('kokoro-local provider backend selection (#3649)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reloads FP32 on WASM instead of reusing an already-loaded WebGPU FP32 model', async () => {
    const fake = createFakeAdapter({
      state: 'ready',
      manifest: { quantization: 'fp32', device: 'webgpu' },
    })
    currentAdapter = fake.adapter

    await fetchSpeech('fp32')

    expect(fake.loads).toEqual([{ quantization: 'fp32', device: 'wasm' }])
    expect(fake.generated).toEqual([{ quantization: 'fp32', device: 'wasm' }])
  })

  it('reloads FP32 on WebGPU instead of reusing an already-loaded WASM FP32 model', async () => {
    const fake = createFakeAdapter({
      state: 'ready',
      manifest: { quantization: 'fp32', device: 'wasm' },
    })
    currentAdapter = fake.adapter

    await fetchSpeech('fp32-webgpu')

    expect(fake.loads).toEqual([{ quantization: 'fp32', device: 'webgpu' }])
    expect(fake.generated).toEqual([{ quantization: 'fp32', device: 'webgpu' }])
  })

  it('reuses the loaded model when both quantization and backend match', async () => {
    const fake = createFakeAdapter({
      state: 'ready',
      manifest: { quantization: 'fp32', device: 'wasm' },
    })
    currentAdapter = fake.adapter

    await fetchSpeech('fp32')
    await fetchSpeech('fp32')

    expect(fake.loads).toEqual([])
    expect(fake.generated).toEqual([
      { quantization: 'fp32', device: 'wasm' },
      { quantization: 'fp32', device: 'wasm' },
    ])
  })

  it('preserves deliberate adapter WebGPU-to-WASM fallback for the same requested model id', async () => {
    const fake = createFakeAdapter({
      state: 'idle',
      manifest: null,
      // Simulate adapter falling back to WASM when WebGPU load is requested.
      loadImpl: quantization => ({ quantization, device: 'wasm' }),
    })
    currentAdapter = fake.adapter

    await fetchSpeech('fp32-webgpu')
    await fetchSpeech('fp32-webgpu')

    expect(fake.loads).toEqual([{ quantization: 'fp32', device: 'webgpu' }])
    expect(fake.generated).toEqual([
      { quantization: 'fp32', device: 'wasm' },
      { quantization: 'fp32', device: 'wasm' },
    ])

    // Switching to a different quantization still triggers a reload.
    await fetchSpeech('fp16-webgpu')
    expect(fake.loads).toEqual([
      { quantization: 'fp32', device: 'webgpu' },
      { quantization: 'fp16', device: 'webgpu' },
    ])
  })

  it('keeps extraMethods.loadModel and listVoices synchronized with speech fetch', async () => {
    const { providerKokoroLocal } = await import('./index')
    const fake = createFakeAdapter({ state: 'idle', manifest: null })
    currentAdapter = fake.adapter

    await providerKokoroLocal.extraMethods!.loadModel!({ model: 'fp32-webgpu', voiceId: '' } as any, {} as any)
    await providerKokoroLocal.extraMethods!.listVoices!({ model: 'fp32-webgpu', voiceId: '' } as any, {} as any)
    await fetchSpeech('fp32-webgpu')

    expect(fake.loads).toEqual([{ quantization: 'fp32', device: 'webgpu' }])

    // Switching to FP32 WASM through speech fetch reloads onto WASM.
    await fetchSpeech('fp32')
    expect(fake.loads).toEqual([
      { quantization: 'fp32', device: 'webgpu' },
      { quantization: 'fp32', device: 'wasm' },
    ])
  })

  it('reloads when adapter state is not ready or running despite a previous manifest', async () => {
    const fake = createFakeAdapter({
      state: 'error',
      manifest: { quantization: 'fp32', device: 'wasm' },
    })
    currentAdapter = fake.adapter

    await fetchSpeech('fp32')

    expect(fake.loads).toEqual([{ quantization: 'fp32', device: 'wasm' }])
  })
})
