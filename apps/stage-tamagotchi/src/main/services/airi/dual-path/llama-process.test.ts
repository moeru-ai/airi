import type { DualPathOpenLocalConfig } from '../../../../shared/eventa/dual-path'
import type { SpawnedProcessLike } from './gpu-process'

import { EventEmitter } from 'node:events'
import { dirname, resolve } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { classifyHardwareTier, parseNvidiaSmiCsv, probeHardwareTier } from './hardware-tier'
import { buildLlamaServerArgs, isReasoningGgufModel, ManagedLlamaServerProcess, resolveLlamaSpawnCwd } from './llama-process'

function createFakeProcess(): SpawnedProcessLike & { emitter: EventEmitter, stderrStream: PassThrough } {
  const emitter = new EventEmitter()
  const stdoutStream = new PassThrough()
  const stderrStream = new PassThrough()
  let exitCode: number | null = null
  const proc: SpawnedProcessLike & { emitter: EventEmitter, stderrStream: PassThrough } = {
    pid: 4242,
    stdout: stdoutStream,
    stderr: stderrStream,
    killed: false,
    get exitCode() {
      return exitCode
    },
    kill: vi.fn(() => {
      proc.killed = true
      exitCode = 0
      queueMicrotask(() => emitter.emit('exit', 0, 'SIGTERM'))
      return true
    }),
    once: emitter.once.bind(emitter) as SpawnedProcessLike['once'],
    on: emitter.on.bind(emitter) as SpawnedProcessLike['on'],
    emitter,
    stderrStream,
  }
  return proc
}

function makeOpenLocalConfig(overrides: Partial<DualPathOpenLocalConfig> = {}): DualPathOpenLocalConfig {
  return {
    pythonExe: '',
    serverScript: '',
    modelPath: '',
    adapterPath: '',
    adapterProfile: '',
    modelProfileId: 'gguf-q4-local',
    prefAdapterPath: '',
    prefManifestPath: '',
    minFreeVramMb: 2400,
    inferenceBackend: 'llama-gguf',
    hardwareMode: 'consumer-auto',
    llamaServerBin: 'llama-server',
    ggufModelPath: 'model-q4_k_m.gguf',
    ggufLoraPath: '',
    idleSleepMinutes: 3,
    ...overrides,
  }
}

describe('hardware-tier classification', () => {
  it('classifies high, mid, low, and cpu tiers with WDDM reserve', () => {
    expect(classifyHardwareTier({ gpuName: 'RTX 4070 Ti', vramTotalMb: 12282, vramFreeMb: 9500 })).toMatchObject({
      tier: 'high',
      recommendedBackend: 'llama-gguf',
      recommendedGpuLayers: 99,
      recommendedCtxSize: 8192,
      recommendedKvCache: 'q8_0',
      wddmReserveMb: 1536,
    })
    expect(classifyHardwareTier({ gpuName: 'RTX 3060 6GB', vramTotalMb: 6144, vramFreeMb: 4200 })).toMatchObject({
      tier: 'mid',
      recommendedGpuLayers: 99,
      recommendedCtxSize: 4096,
      recommendedKvCache: 'q8_0',
    })
    expect(classifyHardwareTier({ gpuName: 'RTX 3050 4GB', vramTotalMb: 4096, vramFreeMb: 2600 })).toMatchObject({
      tier: 'low',
      recommendedGpuLayers: 24,
      recommendedCtxSize: 2048,
      recommendedKvCache: 'q4_0',
    })
    expect(classifyHardwareTier({ vramTotalMb: 0, vramFreeMb: 0 })).toMatchObject({
      tier: 'cpu',
      recommendedGpuLayers: 0,
      recommendedCtxSize: 2048,
      recommendedKvCache: 'q4_0',
    })
  })

  it('parses nvidia-smi CSV output and falls back cleanly to cpu on error', async () => {
    expect(parseNvidiaSmiCsv('NVIDIA GeForce RTX 4070 Ti, 12282, 9559\n')).toEqual({
      gpuName: 'NVIDIA GeForce RTX 4070 Ti',
      vramTotalMb: 12282,
      vramFreeMb: 9559,
    })
    const probed = await probeHardwareTier({ queryNvidiaSmi: async () => 'RTX 4060, 8188, 6100\n' })
    expect(probed.tier).toBe('mid')
    const fallback = await probeHardwareTier({
      queryNvidiaSmi: async () => {
        throw new Error('missing')
      },
    })
    expect(fallback.tier).toBe('cpu')
  })
})

describe('managedLlamaServerProcess', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('builds args with flash-attn, cache-reuse, no-think, and optional lora', () => {
    const mid = classifyHardwareTier({ vramTotalMb: 6144, vramFreeMb: 4500 })
    const args = buildLlamaServerArgs(
      makeOpenLocalConfig({ ggufLoraPath: 'adapter.gguf' }),
      mid,
      18080,
    )
    expect(args).toContain('--cache-reuse')
    expect(args).toContain('--jinja')
    expect(args).toContain('{"enable_thinking":false}')
    expect(args).toContain('--flash-attn')
    expect(args).toContain('--lora')
    expect(args).toContain('adapter.gguf')
  })

  it('enforces strict-gpu mode by rejecting cpu tier while consumer-auto allows it', () => {
    const cpu = classifyHardwareTier({ vramTotalMb: 0, vramFreeMb: 0 })
    expect(() => buildLlamaServerArgs(makeOpenLocalConfig({ hardwareMode: 'strict-gpu' }), cpu, 18080)).toThrow(/Strict GPU mode/)
    expect(buildLlamaServerArgs(makeOpenLocalConfig({ hardwareMode: 'consumer-auto' }), cpu, 18080)).toContain('0')
  })

  it('starts, reports health, sleeps to release VRAM, and wakes transparently', async () => {
    let spawnCount = 0
    const procA = createFakeProcess()
    const procB = createFakeProcess()
    const spawnFn = vi.fn(() => {
      spawnCount += 1
      return spawnCount === 1 ? procA : procB
    })
    const fetchImpl = vi.fn(async () => new Response('{"status":"ok"}', { status: 200 })) as unknown as typeof fetch

    const manager = new ManagedLlamaServerProcess({
      spawnFn,
      fetchImpl,
      allocatePort: async () => 18123,
      pollIntervalMs: 10,
      startupTimeoutMs: 2_000,
    })

    const tier = classifyHardwareTier({ gpuName: 'RTX 4070 Ti', vramTotalMb: 12282, vramFreeMb: 9000 })
    const started = await manager.start(makeOpenLocalConfig(), tier)
    expect(started.state).toBe('running')
    expect(started.baseUrl).toBe('http://127.0.0.1:18123')
    expect(manager.isRunning()).toBe(true)

    const slept = await manager.sleep()
    expect(slept.state).toBe('sleeping')
    expect(slept.sleeping).toBe(true)
    expect(slept.vramAllocatedMb).toBe(0)
    expect(manager.isRunning()).toBe(false)
    expect(procA.kill).toHaveBeenCalled()

    const woke = await manager.ensureStarted(makeOpenLocalConfig(), tier)
    expect(woke.state).toBe('running')
    expect(spawnCount).toBe(2)

    await manager.stop()
    expect(manager.getStatus().state).toBe('stopped')
  })

  it('wires optional control vector with Windows-safe bare filename + cwd and blocks reasoning models', async () => {
    const mid = classifyHardwareTier({ vramTotalMb: 6144, vramFreeMb: 4500 })
    const cvPath = resolve('vectors', 'persona_ortho_qwen25_3b.gguf')
    const cfg = makeOpenLocalConfig({
      ggufModelPath: 'models/qwen2.5-3b-l4-t4-q4_k_m.gguf',
      ggufControlVectorPath: cvPath,
      ggufControlVectorScale: 0.81,
      ggufControlVectorLayerStart: 12,
      ggufControlVectorLayerEnd: 30,
    })

    // Default (disabled): no control vector flag, no cwd override.
    expect(buildLlamaServerArgs(cfg, mid, 18080)).not.toContain('--control-vector-scaled')
    expect(resolveLlamaSpawnCwd(cfg)).toBeUndefined()

    // Enabled on Qwen2.5: bare basename:scale + layer range + absolute -m + cwd=dirname(cvPath).
    const cvArgs = buildLlamaServerArgs(cfg, mid, 18080, { enableControlVector: true })
    expect(cvArgs).toContain('--control-vector-scaled')
    expect(cvArgs).toContain('persona_ortho_qwen25_3b.gguf:0.81')
    expect(cvArgs).toContain('--control-vector-layer-range')
    expect(cvArgs).toContain('12')
    expect(cvArgs).toContain('30')
    expect(cvArgs[cvArgs.indexOf('-m') + 1]).toBe(resolve('models/qwen2.5-3b-l4-t4-q4_k_m.gguf'))
    expect(resolveLlamaSpawnCwd(cfg, { enableControlVector: true })).toBe(dirname(cvPath))

    // Safety guard: reasoning models skip control vector completely.
    expect(isReasoningGgufModel('deepseek-r1-distill-qwen-1.5b-q4_k_m.gguf')).toBe(true)
    expect(isReasoningGgufModel('qwq-32b-q4_k_m.gguf')).toBe(true)
    expect(isReasoningGgufModel('qwen2.5-3b-l4-t4-q4_k_m.gguf')).toBe(false)
    const r1Cfg = makeOpenLocalConfig({
      ggufModelPath: 'models/deepseek-r1-distill-qwen-1.5b-q4_k_m.gguf',
      ggufControlVectorPath: cvPath,
      ggufControlVectorScale: 0.81,
    })
    expect(buildLlamaServerArgs(r1Cfg, mid, 18080, { enableControlVector: true })).not.toContain('--control-vector-scaled')
    expect(resolveLlamaSpawnCwd(r1Cfg, { enableControlVector: true })).toBeUndefined()

    // Spawn options receive cwd and status tracks active vector metadata.
    const proc = createFakeProcess()
    const spawnFn = vi.fn(() => proc)
    const fetchImpl = vi.fn(async () => new Response('{"status":"ok"}', { status: 200 })) as unknown as typeof fetch
    const manager = new ManagedLlamaServerProcess({
      spawnFn,
      fetchImpl,
      allocatePort: async () => 18124,
      pollIntervalMs: 10,
      startupTimeoutMs: 2_000,
    })
    const started = await manager.start(cfg, mid, { enableControlVector: true })
    expect(spawnFn).toHaveBeenCalledWith(
      'llama-server',
      expect.arrayContaining(['--control-vector-scaled', 'persona_ortho_qwen25_3b.gguf:0.81']),
      expect.objectContaining({ cwd: dirname(cvPath) }),
    )
    expect(started.activeControlVectorPath).toBe(cvPath)
    expect(started.activeControlVectorScale).toBe(0.81)
    await manager.stop()
  })

  it('reports busy state via in-flight tracking and llama-server /slots probe', async () => {
    const mid = classifyHardwareTier({ vramTotalMb: 6144, vramFreeMb: 4500 })
    const proc = createFakeProcess()
    let slotsResponse = new Response(JSON.stringify([{ id: 0, is_processing: true }]), { status: 200 })
    const fetchImpl = vi.fn(async (input: string | URL | Request) => String(input).endsWith('/slots')
      ? slotsResponse.clone()
      : new Response('{"status":"ok"}', { status: 200 })) as unknown as typeof fetch
    const manager = new ManagedLlamaServerProcess({
      spawnFn: vi.fn(() => proc),
      fetchImpl,
      allocatePort: async () => 18125,
      pollIntervalMs: 10,
      startupTimeoutMs: 2_000,
    })
    await manager.start(makeOpenLocalConfig(), mid, { enableControlVector: false })
    expect(manager.isBusy()).toBe(false)
    expect(await manager.isServerProcessing()).toBe(true)
    slotsResponse = new Response(JSON.stringify([{ id: 0, is_processing: false }]), { status: 200 })
    expect(await manager.isServerProcessing()).toBe(false)
    const endReq = manager.beginRequest()
    expect(manager.isBusy()).toBe(true)
    expect(await manager.isServerProcessing()).toBe(true)
    endReq()
    expect(manager.isBusy()).toBe(false)
    slotsResponse = new Response('not found', { status: 404 })
    expect(await manager.isServerProcessing()).toBe(false)
    await manager.stop()
  })
})
