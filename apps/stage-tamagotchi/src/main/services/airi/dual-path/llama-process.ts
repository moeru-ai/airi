import type { Buffer } from 'node:buffer'

import type {
  DualPathGpuServerStatus,
  DualPathHardwareTierSnapshot,
  DualPathOpenLocalConfig,
} from '../../../../shared/eventa/dual-path'
import type { SpawnedProcessLike, SpawnFn } from './gpu-process'

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { basename, dirname, resolve } from 'node:path'

import { errorMessageFrom } from '@moeru/std'

import { DEFAULT_MIN_FREE_VRAM_MB } from './config'
import { classifyHardwareTier } from './hardware-tier'

const MAX_STDERR_CHARS = 16 * 1024

function appendBounded(buffer: string, chunk: string, maxChars: number): string {
  const combined = buffer + chunk
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => {
        if (port > 0)
          resolve(port)
        else
          reject(new Error('Failed to allocate a free localhost port for llama-server.'))
      })
    })
  })
}

export interface BuildLlamaServerArgsOptions {
  enableControlVector?: boolean
}

const REASONING_GGUF_MODEL_RE = /(?:^|[-_/\\])(?:deepseek[-_]?r1|qwq|r1[-_]?distill|thinking)/i

export function isReasoningGgufModel(modelPath: string): boolean {
  return REASONING_GGUF_MODEL_RE.test(modelPath)
}

function resolveActiveControlVector(
  config: DualPathOpenLocalConfig,
  options?: BuildLlamaServerArgsOptions,
): { cvPath: string, cvDir: string, cvFileName: string, scale: number, layerStart?: number, layerEnd?: number } | undefined {
  if (options?.enableControlVector !== true)
    return undefined
  const rawPath = config.ggufControlVectorPath?.trim()
  if (!rawPath)
    return undefined
  const scale = config.ggufControlVectorScale
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0)
    return undefined
  if (isReasoningGgufModel(config.ggufModelPath))
    return undefined

  const cvPath = resolve(rawPath)
  const layerStart = typeof config.ggufControlVectorLayerStart === 'number' && Number.isInteger(config.ggufControlVectorLayerStart) && config.ggufControlVectorLayerStart >= 1
    ? config.ggufControlVectorLayerStart
    : undefined
  const layerEnd = typeof config.ggufControlVectorLayerEnd === 'number' && Number.isInteger(config.ggufControlVectorLayerEnd) && config.ggufControlVectorLayerEnd >= 1
    ? config.ggufControlVectorLayerEnd
    : undefined

  return {
    cvPath,
    cvDir: dirname(cvPath),
    cvFileName: basename(cvPath),
    scale,
    ...(layerStart !== undefined && layerEnd !== undefined && layerStart <= layerEnd ? { layerStart, layerEnd } : {}),
  }
}

export function resolveLlamaSpawnCwd(
  config: DualPathOpenLocalConfig,
  options?: BuildLlamaServerArgsOptions,
): string | undefined {
  return resolveActiveControlVector(config, options)?.cvDir
}

export function buildLlamaServerArgs(
  config: DualPathOpenLocalConfig,
  tier: DualPathHardwareTierSnapshot,
  port: number,
  options?: BuildLlamaServerArgsOptions,
): string[] {
  const gpuLayers = typeof config.llamaGpuLayers === 'number' && Number.isFinite(config.llamaGpuLayers)
    ? Math.max(0, Math.floor(config.llamaGpuLayers))
    : tier.recommendedGpuLayers
  const ctxSize = typeof config.llamaCtxSize === 'number' && Number.isFinite(config.llamaCtxSize) && config.llamaCtxSize >= 512
    ? Math.floor(config.llamaCtxSize)
    : tier.recommendedCtxSize
  const kvCache = config.llamaKvCacheType ?? tier.recommendedKvCache

  if (config.hardwareMode === 'strict-gpu' && (tier.tier === 'cpu' || gpuLayers === 0)) {
    const err = new Error(`Strict GPU mode forbids CPU fallback for llama-server (tier=${tier.tier}, gpuLayers=${gpuLayers}).`)
    err.name = 'GpuRequiredError'
    throw err
  }

  const activeCv = resolveActiveControlVector(config, options)
  const modelArg = activeCv ? resolve(config.ggufModelPath.trim()) : config.ggufModelPath.trim()

  const args = [
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '-m',
    modelArg,
    '-ngl',
    String(gpuLayers),
    '-c',
    String(ctxSize),
    '-ctk',
    kvCache,
    '-ctv',
    kvCache,
    '--cache-reuse',
    '256',
    '--jinja',
    '--reasoning-format',
    'deepseek',
    '--chat-template-kwargs',
    '{"enable_thinking":false}',
  ]

  if (gpuLayers > 0)
    args.push('--flash-attn', 'on')

  if (config.ggufLoraPath?.trim()) {
    const loraArg = activeCv ? resolve(config.ggufLoraPath.trim()) : config.ggufLoraPath.trim()
    args.push('--lora', loraArg)
  }

  if (activeCv) {
    // llama-server splits --control-vector-scaled on the first ':' (FNAME:SCALE).
    // Passing a bare filename with spawn cwd=dirname(cvPath) avoids Windows drive-letter colon failures.
    args.push('--control-vector-scaled', `${activeCv.cvFileName}:${activeCv.scale}`)
    if (activeCv.layerStart !== undefined && activeCv.layerEnd !== undefined)
      args.push('--control-vector-layer-range', String(activeCv.layerStart), String(activeCv.layerEnd))
  }

  return args
}

export interface ManagedLlamaServerProcessOptions {
  spawnFn?: SpawnFn
  fetchImpl?: typeof fetch
  allocatePort?: () => Promise<number>
  startupTimeoutMs?: number
  pollIntervalMs?: number
  stopGraceMs?: number
  healthTimeoutMs?: number
  initialMinFreeVramMb?: number
}

export class ManagedLlamaServerProcess {
  private readonly spawnFn: SpawnFn
  private readonly fetchImpl: typeof fetch
  private readonly allocatePort: () => Promise<number>
  private readonly startupTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly stopGraceMs: number
  private readonly healthTimeoutMs: number

  private child: SpawnedProcessLike | undefined
  private startPromise: Promise<DualPathGpuServerStatus> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private idleSleepMs = 0
  private lastActivityAt = 0
  private inFlightCount = 0
  private status: DualPathGpuServerStatus

  constructor(options: ManagedLlamaServerProcessOptions = {}) {
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.allocatePort = options.allocatePort ?? allocateFreePort
    this.startupTimeoutMs = options.startupTimeoutMs ?? 90_000
    this.pollIntervalMs = options.pollIntervalMs ?? 250
    this.stopGraceMs = options.stopGraceMs ?? 3_000
    this.healthTimeoutMs = options.healthTimeoutMs ?? 3_000
    this.status = {
      state: 'stopped',
      backend: 'llama-gguf',
      minFreeVramMb: options.initialMinFreeVramMb ?? DEFAULT_MIN_FREE_VRAM_MB,
      pid: null,
      sleeping: false,
    }
  }

  getStatus(): DualPathGpuServerStatus {
    return { ...this.status }
  }

  getBaseUrl(): string | undefined {
    return this.status.state === 'running' ? this.status.baseUrl : undefined
  }

  isRunning(): boolean {
    return this.status.state === 'running' && Boolean(this.status.baseUrl)
  }

  isSleeping(): boolean {
    return this.status.state === 'sleeping'
  }

  isBusy(): boolean {
    return this.inFlightCount > 0
  }

  async isServerProcessing(timeoutMs = 800): Promise<boolean> {
    if (this.isBusy())
      return true
    const baseUrl = this.getBaseUrl()?.replace(/\/$/, '')
    if (!baseUrl)
      return false
    try {
      const res = await this.fetchImpl(`${baseUrl}/slots`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok)
        return false
      const slots = await res.json() as unknown
      if (!Array.isArray(slots))
        return false
      return slots.some(slot => Boolean(slot && typeof slot === 'object' && (slot as { is_processing?: unknown }).is_processing === true))
    }
    catch {
      return false
    }
  }

  touchActivity(): void {
    this.lastActivityAt = Date.now()
    this.scheduleIdleSleep()
  }

  beginRequest(): () => void {
    this.inFlightCount += 1
    this.lastActivityAt = Date.now()
    this.clearIdleTimer()
    let ended = false
    return () => {
      if (ended)
        return
      ended = true
      this.inFlightCount = Math.max(0, this.inFlightCount - 1)
      this.lastActivityAt = Date.now()
      this.scheduleIdleSleep()
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleSleep(): void {
    this.clearIdleTimer()
    if (this.idleSleepMs <= 0 || !this.isRunning())
      return
    const elapsed = Math.max(0, Date.now() - this.lastActivityAt)
    const remaining = Math.max(50, this.idleSleepMs - elapsed)
    this.idleTimer = setTimeout(() => {
      if (this.inFlightCount > 0 || !this.isRunning()) {
        this.scheduleIdleSleep()
        return
      }
      if (Date.now() - this.lastActivityAt >= this.idleSleepMs)
        void this.sleep()
      else
        this.scheduleIdleSleep()
    }, remaining)
    this.idleTimer.unref?.()
  }

  async ensureStarted(config: DualPathOpenLocalConfig, tier?: DualPathHardwareTierSnapshot, options?: BuildLlamaServerArgsOptions): Promise<DualPathGpuServerStatus> {
    if (this.isRunning() && this.child) {
      this.touchActivity()
      return this.getStatus()
    }
    return await this.start(config, tier, options)
  }

  async start(config: DualPathOpenLocalConfig, maybeTier?: DualPathHardwareTierSnapshot, options?: BuildLlamaServerArgsOptions): Promise<DualPathGpuServerStatus> {
    if (this.isRunning() && this.child) {
      this.touchActivity()
      return this.getStatus()
    }
    if (this.startPromise)
      return await this.startPromise

    if (!config.llamaServerBin?.trim())
      throw new Error('llama-server binary path (llamaServerBin) is not configured.')
    if (!config.ggufModelPath?.trim())
      throw new Error('GGUF model path (ggufModelPath) is not configured.')

    const tier = maybeTier ?? classifyHardwareTier({ vramTotalMb: 0, vramFreeMb: 0 })
    const port = await this.allocatePort()
    const args = buildLlamaServerArgs(config, tier, port, options)
    const activeCv = resolveActiveControlVector(config, options)
    const spawnCwd = activeCv?.cvDir
    const gpuLayers = typeof config.llamaGpuLayers === 'number' && Number.isFinite(config.llamaGpuLayers)
      ? Math.max(0, Math.floor(config.llamaGpuLayers))
      : tier.recommendedGpuLayers
    const ctxSize = typeof config.llamaCtxSize === 'number' && Number.isFinite(config.llamaCtxSize) && config.llamaCtxSize >= 512
      ? Math.floor(config.llamaCtxSize)
      : tier.recommendedCtxSize
    const kvCacheType = config.llamaKvCacheType ?? tier.recommendedKvCache
    const idleMinutes = typeof config.idleSleepMinutes === 'number' && Number.isFinite(config.idleSleepMinutes) && config.idleSleepMinutes >= 0
      ? config.idleSleepMinutes
      : tier.recommendedIdleSleepMinutes
    this.idleSleepMs = Math.round(idleMinutes * 60_000)

    const activeGgufLoraPath = config.ggufLoraPath?.trim() || undefined
    this.status = {
      state: 'starting',
      backend: 'llama-gguf',
      hardwareTier: tier.tier,
      gpuLayers,
      ctxSize,
      kvCacheType,
      activeGgufLoraPath,
      ...(activeCv ? { activeControlVectorPath: activeCv.cvPath, activeControlVectorScale: activeCv.scale } : {}),
      minFreeVramMb: Math.floor(config.minFreeVramMb || DEFAULT_MIN_FREE_VRAM_MB),
      pid: null,
      sleeping: false,
    }

    this.startPromise = new Promise<DualPathGpuServerStatus>((resolve, reject) => {
      let settled = false
      let stderrBuffer = ''
      let child: SpawnedProcessLike
      let pollTimer: ReturnType<typeof setTimeout> | undefined
      let startupTimer: ReturnType<typeof setTimeout> | undefined
      const baseUrl = `http://127.0.0.1:${port}`

      const clearTimers = () => {
        if (startupTimer)
          clearTimeout(startupTimer)
        if (pollTimer)
          clearTimeout(pollTimer)
      }

      const fail = (error: Error) => {
        if (settled)
          return
        settled = true
        clearTimers()
        this.clearIdleTimer()
        this.status = {
          state: 'error',
          backend: 'llama-gguf',
          hardwareTier: tier.tier,
          gpuLayers,
          ctxSize,
          kvCacheType,
          minFreeVramMb: this.status.minFreeVramMb,
          pid: null,
          sleeping: false,
          lastError: error.message,
        }
        const activeChild = this.child
        this.child = undefined
        if (activeChild && !activeChild.killed && activeChild.exitCode == null) {
          try {
            activeChild.kill('SIGTERM')
          }
          catch {
            // Process may already be gone.
          }
        }
        reject(error)
      }

      startupTimer = setTimeout(() => {
        const suffix = stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : ''
        fail(new Error(`llama-server timed out waiting for /health after ${this.startupTimeoutMs}ms${suffix}`))
      }, this.startupTimeoutMs)

      try {
        child = this.spawnFn(config.llamaServerBin.trim(), args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          ...(spawnCwd ? { cwd: spawnCwd } : {}),
        })
      }
      catch (error) {
        fail(new Error(errorMessageFrom(error) ?? String(error)))
        return
      }

      this.child = child
      this.status = {
        ...this.status,
        pid: child.pid ?? null,
      }

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderrBuffer = appendBounded(stderrBuffer, text, MAX_STDERR_CHARS)
      })
      child.stdout?.on('data', () => {
        // Drain stdout so pipe never blocks.
      })

      child.once('error', (error: Error) => {
        fail(error)
      })

      child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        if (!settled) {
          const detail = stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : ''
          fail(new Error(`llama-server exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail}`))
          return
        }
        if (this.child === child) {
          this.child = undefined
          this.clearIdleTimer()
          if (this.status.state !== 'stopped' && this.status.state !== 'sleeping') {
            const detail = stderrBuffer.trim()
            this.status = {
              state: 'stopped',
              backend: 'llama-gguf',
              hardwareTier: tier.tier,
              minFreeVramMb: this.status.minFreeVramMb,
              pid: null,
              sleeping: false,
              lastError: code && code !== 0 ? (detail || `llama-server exited with code ${code}`) : undefined,
            }
          }
        }
      })

      const pollHealth = async () => {
        if (settled)
          return
        try {
          const res = await this.fetchImpl(`${baseUrl}/health`, {
            method: 'GET',
            signal: AbortSignal.timeout(this.healthTimeoutMs),
          })
          if (res.ok && !settled) {
            settled = true
            clearTimers()
            this.lastActivityAt = Date.now()
            this.status = {
              state: 'running',
              backend: 'llama-gguf',
              hardwareTier: tier.tier,
              host: '127.0.0.1',
              port,
              baseUrl,
              gpu: tier.gpuName,
              gpuLayers,
              ctxSize,
              kvCacheType,
              activeGgufLoraPath,
              ...(activeCv ? { activeControlVectorPath: activeCv.cvPath, activeControlVectorScale: activeCv.scale } : {}),
              allParamsOnCuda: gpuLayers >= 99 && tier.tier !== 'cpu',
              minFreeVramMb: this.status.minFreeVramMb,
              vramFreeMb: tier.vramFreeMb,
              vramTotalMb: tier.vramTotalMb,
              hooksActive: 0,
              pid: child.pid ?? null,
              sleeping: false,
            }
            this.scheduleIdleSleep()
            resolve(this.getStatus())
            return
          }
        }
        catch {
          // Server still initializing model weights.
        }
        if (!settled)
          pollTimer = setTimeout(() => void pollHealth(), this.pollIntervalMs)
      }

      void pollHealth()
    }).finally(() => {
      this.startPromise = undefined
    })

    return await this.startPromise
  }

  async health(): Promise<DualPathGpuServerStatus> {
    const baseUrl = this.getBaseUrl()
    if (!baseUrl)
      return this.getStatus()
    try {
      const res = await this.fetchImpl(`${baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      })
      if (!res.ok) {
        this.status = {
          ...this.status,
          lastError: `llama-server health HTTP ${res.status}`,
        }
        return this.getStatus()
      }
      this.status = {
        ...this.status,
        lastError: undefined,
      }
      return this.getStatus()
    }
    catch (error) {
      this.status = {
        ...this.status,
        lastError: errorMessageFrom(error) ?? String(error),
      }
      return this.getStatus()
    }
  }

  private async terminate(targetState: 'stopped' | 'sleeping'): Promise<DualPathGpuServerStatus> {
    this.clearIdleTimer()
    const activeChild = this.child
    this.child = undefined
    this.status = {
      state: targetState,
      backend: 'llama-gguf',
      hardwareTier: this.status.hardwareTier,
      activeGgufLoraPath: undefined,
      activeControlVectorPath: undefined,
      activeControlVectorScale: undefined,
      minFreeVramMb: this.status.minFreeVramMb,
      pid: null,
      sleeping: targetState === 'sleeping',
      vramAllocatedMb: 0,
    }

    if (!activeChild || activeChild.exitCode != null)
      return this.getStatus()

    await new Promise<void>((resolve) => {
      let done = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (done)
          return
        done = true
        if (killTimer)
          clearTimeout(killTimer)
        resolve()
      }
      killTimer = setTimeout(() => {
        try {
          activeChild.kill('SIGKILL')
        }
        catch {
          // Already exited.
        }
        finish()
      }, this.stopGraceMs)
      activeChild.once('exit', finish)
      try {
        activeChild.kill('SIGTERM')
      }
      catch {
        finish()
      }
    })
    return this.getStatus()
  }

  async sleep(): Promise<DualPathGpuServerStatus> {
    return await this.terminate('sleeping')
  }

  async stop(): Promise<void> {
    await this.terminate('stopped')
  }
}
