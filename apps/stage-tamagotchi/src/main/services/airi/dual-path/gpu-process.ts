import type { SpawnOptions } from 'node:child_process'
import type { Readable } from 'node:stream'

import type {
  DualPathContinualUpdateResponse,
  DualPathExportBundleResponse,
  DualPathGpuServerStatus,
  DualPathOpenLocalConfig,
} from '../../../../shared/eventa/dual-path'

import process from 'node:process'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { delimiter } from 'node:path'

import { errorMessageFrom } from '@moeru/std'

import { DEFAULT_MIN_FREE_VRAM_MB } from './config'

const MAX_STDERR_CHARS = 16 * 1024

export interface SpawnedProcessLike {
  pid?: number
  stdout?: Readable | null
  stderr?: Readable | null
  killed?: boolean
  exitCode?: number | null
  kill: (signal?: NodeJS.Signals | number) => boolean
  once: {
    (event: 'error', listener: (error: Error) => void): unknown
    (event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  }
  on: {
    (event: 'error', listener: (error: Error) => void): unknown
    (event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  }
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => SpawnedProcessLike

export interface ManagedGpuInferenceProcessOptions {
  spawnFn?: SpawnFn
  fetchImpl?: typeof fetch
  startupTimeoutMs?: number
  stopGraceMs?: number
  healthTimeoutMs?: number
  continualTimeoutMs?: number
  initialMinFreeVramMb?: number
}

interface ReadyHandshakePayload {
  ready?: boolean
  host?: string
  port?: number
  gpu?: string
  allParamsOnCuda?: boolean
  vramFreeMb?: number
  adapterLoaded?: boolean
  adapterProfile?: string
  hooksActive?: number
}

interface HealthResponsePayload {
  ok?: boolean
  gpu?: string
  allParamsOnCuda?: boolean
  adapterLoaded?: boolean
  adapterProfile?: string
  minFreeVramMb?: number
  vramAllocatedMb?: number
  vramFreeMb?: number
  vramTotalMb?: number
  hooksActive?: number
  error?: string
}

function appendBounded(buffer: string, chunk: string, maxChars: number): string {
  const combined = buffer + chunk
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined
}

function postJsonWithNodeHttp(
  url: string,
  body: string,
  timeoutMs: number,
): Promise<{ ok: boolean, status: number, text: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finishResolve = (value: { ok: boolean, status: number, text: string }) => {
      if (settled)
        return
      settled = true
      resolve(value)
    }
    const finishReject = (error: Error) => {
      if (settled)
        return
      settled = true
      reject(error)
    }

    const parsed = new URL(url)
    const req = httpRequest(parsed, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body, 'utf8')),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        finishResolve({
          ok: status >= 200 && status < 300,
          status,
          text: Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', (err) => {
        finishReject(err instanceof Error ? err : new Error(String(err)))
      })
    })

    // Avoid undici global fetch()'s hardcoded 300s headersTimeout during long CUDA training.
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request to ${parsed.pathname} timed out after ${timeoutMs}ms`))
    })
    req.on('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)))
    })
    req.write(body)
    req.end()
  })
}

function formatStartupFailure(exitCode: number | null, signal: NodeJS.Signals | null, stderr: string): Error {
  const trimmed = stderr.trim()
  if (trimmed.includes('InsufficientVramError')) {
    const line = trimmed.split(/\r?\n/).find(item => item.includes('InsufficientVramError')) ?? trimmed
    const err = new Error(line)
    err.name = 'InsufficientVramError'
    return err
  }
  if (trimmed.includes('GpuRequiredError')) {
    const line = trimmed.split(/\r?\n/).find(item => item.includes('GpuRequiredError')) ?? trimmed
    const err = new Error(line)
    err.name = 'GpuRequiredError'
    return err
  }
  const detail = trimmed ? `: ${trimmed}` : ''
  return new Error(`GPU inference server exited before ready (code=${exitCode ?? 'null'}, signal=${signal ?? 'null'})${detail}`)
}

export function buildGpuServerArgs(config: DualPathOpenLocalConfig): string[] {
  const minFreeVramMb = Math.floor(config.minFreeVramMb)
  if (!Number.isFinite(minFreeVramMb) || minFreeVramMb <= 0)
    throw new RangeError(`minFreeVramMb must be a positive integer (got ${config.minFreeVramMb})`)

  const args = [
    '-B',
    '-X',
    'utf8',
    config.serverScript,
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--model',
    config.modelPath,
  ]

  if (config.modelProfileId?.trim())
    args.push('--model-profile', config.modelProfileId.trim())

  if (config.adapterPath.trim()) {
    args.push('--adapter', config.adapterPath.trim())
    if (config.adapterProfile.trim())
      args.push('--profile', config.adapterProfile.trim())
  }

  // Strictly propagate caller's VRAM floor; never lower it or fall back to CPU.
  args.push('--min-free-vram-mb', String(minFreeVramMb))
  return args
}

export class ManagedGpuInferenceProcess {
  private readonly spawnFn: SpawnFn
  private readonly fetchImpl: typeof fetch
  private readonly startupTimeoutMs: number
  private readonly stopGraceMs: number
  private readonly healthTimeoutMs: number
  private readonly continualTimeoutMs: number

  private child: SpawnedProcessLike | undefined
  private startPromise: Promise<DualPathGpuServerStatus> | undefined
  private status: DualPathGpuServerStatus

  constructor(options: ManagedGpuInferenceProcessOptions = {}) {
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, args, opts))
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.startupTimeoutMs = options.startupTimeoutMs ?? 120_000
    this.stopGraceMs = options.stopGraceMs ?? 3_000
    this.healthTimeoutMs = options.healthTimeoutMs ?? 5_000
    this.continualTimeoutMs = options.continualTimeoutMs ?? 420_000
    this.status = {
      state: 'stopped',
      minFreeVramMb: options.initialMinFreeVramMb ?? DEFAULT_MIN_FREE_VRAM_MB,
      pid: null,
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

  async ensureStarted(config: DualPathOpenLocalConfig): Promise<DualPathGpuServerStatus> {
    return await this.start(config)
  }

  async start(config: DualPathOpenLocalConfig): Promise<DualPathGpuServerStatus> {
    if (this.status.state === 'running' && this.child)
      return this.getStatus()
    if (this.startPromise)
      return await this.startPromise

    if (!config.pythonExe.trim())
      throw new Error('GPU server pythonExe is not configured.')
    if (!config.serverScript.trim())
      throw new Error('GPU server serverScript is not configured.')
    if (!config.modelPath.trim())
      throw new Error('GPU server modelPath is not configured.')

    const args = buildGpuServerArgs(config)
    const minFreeVramMb = Math.floor(config.minFreeVramMb)

    this.status = {
      state: 'starting',
      minFreeVramMb,
      pid: null,
    }

    this.startPromise = new Promise<DualPathGpuServerStatus>((resolve, reject) => {
      let settled = false
      let stdoutBuffer = ''
      let stderrBuffer = ''
      let child: SpawnedProcessLike

      let startupTimer: ReturnType<typeof setTimeout> | undefined
      const clearTimer = () => {
        if (startupTimer)
          clearTimeout(startupTimer)
      }

      const fail = (error: Error) => {
        if (settled)
          return
        settled = true
        clearTimer()
        this.status = {
          state: 'error',
          minFreeVramMb,
          pid: null,
          lastError: error.message,
        }
        const activeChild = this.child
        this.child = undefined
        if (activeChild && !activeChild.killed && activeChild.exitCode == null) {
          try {
            activeChild.kill('SIGTERM')
          }
          catch {
            // Process may have already exited.
          }
        }
        reject(error)
      }

      startupTimer = setTimeout(() => {
        const suffix = stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : ''
        fail(new Error(`GPU inference server timed out waiting for ready handshake after ${this.startupTimeoutMs}ms${suffix}`))
      }, this.startupTimeoutMs)

      try {
        const extraPythonPath = config.pythonPathExtra?.trim() || process.env.AIRI_OPEN_LOCAL_PYTHONPATH?.trim() || ''
        const spawnEnv: NodeJS.ProcessEnv = { ...process.env }
        if (extraPythonPath) {
          const existing = process.env.PYTHONPATH?.trim()
          spawnEnv.PYTHONPATH = existing ? `${extraPythonPath}${delimiter}${existing}` : extraPythonPath
        }
        const spawnOptions: SpawnOptions = {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env: spawnEnv,
        }
        child = this.spawnFn(config.pythonExe.trim(), args, spawnOptions)
      }
      catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        fail(err)
        return
      }

      this.child = child
      this.status = {
        ...this.status,
        pid: child.pid ?? null,
      }

      const handleStdoutLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed || !trimmed.startsWith('{'))
          return
        let parsed: ReadyHandshakePayload
        try {
          parsed = JSON.parse(trimmed) as ReadyHandshakePayload
        }
        catch {
          return
        }
        if (parsed.ready === true && typeof parsed.port === 'number' && parsed.port > 0) {
          if (settled)
            return
          settled = true
          clearTimer()
          const host = typeof parsed.host === 'string' && parsed.host ? parsed.host : '127.0.0.1'
          this.status = {
            state: 'running',
            host,
            port: parsed.port,
            baseUrl: `http://${host}:${parsed.port}`,
            gpu: parsed.gpu,
            allParamsOnCuda: parsed.allParamsOnCuda,
            adapterLoaded: parsed.adapterLoaded,
            adapterProfile: parsed.adapterProfile,
            minFreeVramMb,
            vramFreeMb: parsed.vramFreeMb,
            hooksActive: parsed.hooksActive,
            pid: child.pid ?? null,
          }
          resolve(this.getStatus())
        }
      }

      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        let newlineIndex = stdoutBuffer.indexOf('\n')
        while (newlineIndex !== -1) {
          const line = stdoutBuffer.slice(0, newlineIndex)
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
          handleStdoutLine(line)
          newlineIndex = stdoutBuffer.indexOf('\n')
        }
      })

      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderrBuffer = appendBounded(stderrBuffer, text, MAX_STDERR_CHARS)
      })

      child.once('error', (error: Error) => {
        fail(error)
      })

      child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        if (!settled) {
          fail(formatStartupFailure(code, signal, stderrBuffer))
          return
        }
        if (this.child === child) {
          this.child = undefined
          if (this.status.state !== 'stopped') {
            const detail = stderrBuffer.trim()
            this.status = {
              state: 'stopped',
              minFreeVramMb: this.status.minFreeVramMb,
              pid: null,
              lastError: code && code !== 0
                ? (detail || `GPU inference server exited with code ${code}`)
                : undefined,
            }
          }
        }
      })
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
      const response = await this.fetchImpl(`${baseUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.healthTimeoutMs),
      })
      const text = await response.text()
      const data = text ? (JSON.parse(text) as HealthResponsePayload) : {}
      if (!response.ok) {
        this.status = {
          ...this.status,
          lastError: data.error ?? `Health HTTP ${response.status}`,
        }
        return this.getStatus()
      }

      this.status = {
        ...this.status,
        gpu: typeof data.gpu === 'string' ? data.gpu : this.status.gpu,
        allParamsOnCuda: typeof data.allParamsOnCuda === 'boolean' ? data.allParamsOnCuda : this.status.allParamsOnCuda,
        adapterLoaded: typeof data.adapterLoaded === 'boolean' ? data.adapterLoaded : this.status.adapterLoaded,
        adapterProfile: typeof data.adapterProfile === 'string' ? data.adapterProfile : this.status.adapterProfile,
        minFreeVramMb: typeof data.minFreeVramMb === 'number' ? data.minFreeVramMb : this.status.minFreeVramMb,
        vramAllocatedMb: typeof data.vramAllocatedMb === 'number' ? data.vramAllocatedMb : this.status.vramAllocatedMb,
        vramFreeMb: typeof data.vramFreeMb === 'number' ? data.vramFreeMb : this.status.vramFreeMb,
        vramTotalMb: typeof data.vramTotalMb === 'number' ? data.vramTotalMb : this.status.vramTotalMb,
        hooksActive: typeof data.hooksActive === 'number' ? data.hooksActive : this.status.hooksActive,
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

  private async postJson(
    url: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ ok: boolean, status: number, text: string }> {
    const body = JSON.stringify(payload)
    if (this.fetchImpl === globalThis.fetch)
      return await postJsonWithNodeHttp(url, body, timeoutMs)

    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    })
    return {
      ok: response.ok,
      status: response.status,
      text: await response.text(),
    }
  }

  async runContinualUpdate(payload: Record<string, unknown>): Promise<DualPathContinualUpdateResponse> {
    const baseUrl = this.getBaseUrl()
    if (!baseUrl) {
      return {
        ok: false,
        error: 'GPU inference server is not running.',
      }
    }

    try {
      const response = await this.postJson(`${baseUrl}/v1/continual/update`, payload, this.continualTimeoutMs)
      const text = response.text
      let data: Record<string, unknown> = {}
      if (text) {
        try {
          const parsed = JSON.parse(text) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            data = parsed as Record<string, unknown>
        }
        catch {
          return {
            ok: false,
            error: `Invalid JSON from /v1/continual/update (HTTP ${response.status}): ${text}`,
          }
        }
      }

      const reasons = Array.isArray(data.reasons)
        ? data.reasons.map(item => String(item))
        : undefined
      const gatePassed = typeof data.gatePassed === 'boolean' ? data.gatePassed : undefined
      const ok = typeof data.ok === 'boolean' ? data.ok : response.ok

      return {
        ok,
        gatePassed,
        reasons,
        error: typeof data.error === 'string'
          ? data.error
          : (!response.ok ? (text || `HTTP ${response.status}`) : undefined),
        replayRatio: typeof data.replayRatio === 'number' ? data.replayRatio : undefined,
        replayCount: typeof data.replayCount === 'number' ? data.replayCount : undefined,
        currentCount: typeof data.currentCount === 'number' ? data.currentCount : undefined,
        totalCount: typeof data.totalCount === 'number' ? data.totalCount : undefined,
        peftDir: typeof data.peftDir === 'string' && data.peftDir ? data.peftDir : undefined,
        deltaPath: typeof data.deltaPath === 'string' && data.deltaPath
          ? data.deltaPath
          : (typeof data.promotedPath === 'string' && data.promotedPath ? data.promotedPath : undefined),
        warmStartedFrom: typeof data.warmStartedFrom === 'string' && data.warmStartedFrom ? data.warmStartedFrom : undefined,
        ggufLoraPath: typeof data.ggufLoraPath === 'string' && data.ggufLoraPath ? data.ggufLoraPath : undefined,
        ggufLoraSha256: typeof data.ggufLoraSha256 === 'string' && data.ggufLoraSha256 ? data.ggufLoraSha256 : undefined,
        ggufConversionError: typeof data.ggufConversionError === 'string' && data.ggufConversionError ? data.ggufConversionError : undefined,
        details: data,
      }
    }
    catch (error) {
      return {
        ok: false,
        error: errorMessageFrom(error) ?? String(error),
      }
    }
  }

  async exportContinualBundle(payload: Record<string, unknown>): Promise<DualPathExportBundleResponse> {
    const baseUrl = this.getBaseUrl()
    if (!baseUrl) {
      return {
        ok: false,
        error: 'GPU inference server is not running.',
      }
    }

    try {
      const response = await this.postJson(`${baseUrl}/v1/continual/export`, payload, this.continualTimeoutMs)
      const text = response.text
      let data: Record<string, unknown> = {}
      if (text) {
        try {
          const parsed = JSON.parse(text) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            data = parsed as Record<string, unknown>
        }
        catch {
          return {
            ok: false,
            error: `Invalid JSON from /v1/continual/export (HTTP ${response.status}): ${text}`,
          }
        }
      }

      if (!response.ok || data.ok === false) {
        return {
          ok: false,
          error: typeof data.error === 'string' ? data.error : `HTTP ${response.status}`,
        }
      }

      return {
        ok: true,
        bundlePath: typeof data.bundlePath === 'string' ? data.bundlePath : undefined,
        manifestPath: typeof data.manifestPath === 'string' ? data.manifestPath : undefined,
        recordCount: typeof data.recordCount === 'number' ? data.recordCount : undefined,
      }
    }
    catch (error) {
      return {
        ok: false,
        error: errorMessageFrom(error) ?? String(error),
      }
    }
  }

  async stop(): Promise<void> {
    const activeChild = this.child
    const minFreeVramMb = this.status.minFreeVramMb
    this.child = undefined
    this.status = {
      state: 'stopped',
      minFreeVramMb,
      pid: null,
    }

    if (!activeChild || activeChild.exitCode != null)
      return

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
          // Process already gone.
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
  }
}
