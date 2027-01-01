import type { SpawnOptions } from 'node:child_process'

import type {
  DualPathOpenLocalConfig,
  DualPathRuntimeStatus,
  DualPathStepResponse,
} from '../../../../shared/eventa/dual-path'
import type { SpawnedProcessLike } from './gpu-process'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { defineInvoke } from '@moeru/eventa'
import { createContext as createMainContext } from '@moeru/eventa/adapters/electron/main'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  electronDualPathCheckCompletion,
  electronDualPathCompilePersonaVector,
  electronDualPathDelegateOnce,
  electronDualPathEnsureLocalChatEndpoint,
  electronDualPathExportBundle,
  electronDualPathGetAutonomyCurve,
  electronDualPathGetConfig,
  electronDualPathGetHardwareTier,
  electronDualPathGetPrefStatus,
  electronDualPathGetStatus,
  electronDualPathGetTaskState,
  electronDualPathGetUserPreferences,
  electronDualPathReadEvidence,
  electronDualPathRecordPromptContext,
  electronDualPathRecordUserTurn,
  electronDualPathRevokePreference,
  electronDualPathRunContinualUpdate,
  electronDualPathSaveConfig,
  electronDualPathSaveUserPreferences,
  electronDualPathSleepGpuServer,
  electronDualPathStartGpuServer,
  electronDualPathStep,
  electronDualPathStopGpuServer,
  electronDualPathSwitchPath,
} from '../../../../shared/eventa/dual-path'
import { emitAppBeforeQuit } from '../../../libs/bootkit/lifecycle'
import { createWindowIpc } from '../../../libs/electron/testing/window-ipc'
import {
  DEFAULT_MIN_FREE_VRAM_MB,
  DEFAULT_MODEL_PROFILE_ID,
  DEFAULT_OPEN_LOCAL_MODEL_PATH,
  getDualPathConfigPath,
  loadDualPathConfig,
  resolveDefaultModelPath,
  resolveDefaultPrefAdapter,
  resolveDefaultPythonExe,
  saveDualPathConfig,
  toRedactedConfigView,
} from './config'
import { buildGpuServerArgs, ManagedGpuInferenceProcess } from './gpu-process'
import {
  computeDynamicTrainingFreeVramMb,
  estimateModelWeightsMb,
  evaluateTrainingReadiness,
  parseNvidiaSmiCsv,
} from './hardware-tier'
import { setupDualPathRuntime } from './index'

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn() } }))

class MockChildProcess extends EventEmitter implements SpawnedProcessLike {
  pid = 42424
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  exitCode: number | null = null
  killSignals: Array<NodeJS.Signals | number | undefined> = []

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal)
    this.killed = true
    queueMicrotask(() => {
      this.exitCode = 0
      this.emit('exit', 0, typeof signal === 'string' ? signal : null)
    })
    return true
  }
}

function createElectronEventaPair() {
  const ipcMain = new EventEmitter()
  const main = createMainContext(ipcMain as never)
  const renderer = createWindowIpc(ipcMain)
  const subframe = createWindowIpc(ipcMain)
  subframe.ipcRenderer.send = (channel: string, payload: unknown) =>
    ipcMain.emit(channel, { sender: subframe.window.webContents, senderFrame: {} }, payload)
  return {
    mainContext: main.context,
    rendererContext: renderer.context,
    subframeContext: subframe.context,
    dispose: () => {
      main.dispose()
      renderer.window.emit('closed')
      subframe.window.emit('closed')
    },
  }
}

describe('dual-path stage-tamagotchi integration', () => {
  let tempDir: string
  const cleanups: Array<() => void> = []

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'airi-dual-path-test-'))
  })

  afterEach(() => {
    while (cleanups.length > 0)
      cleanups.pop()?.()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('loads defaults, redacts apiKey, and preserves existing key on partial save', () => {
    const initial = loadDualPathConfig(tempDir)
    expect(initial.activePath).toBe('closed-api')
    expect(initial.closedApi.baseUrl).toBe('https://api.openai.com')
    expect(initial.closedApi.model).toBe('gpt-4o-mini')
    expect(initial.closedApi.apiKey).toBe('')
    expect(initial.openLocal.minFreeVramMb).toBe(6800)
    // D3 fix: no hardcoded a5/T3.safetensors default.
    expect(initial.openLocal.adapterPath).toBe('')
    expect(initial.openLocal.adapterProfile).toBe('')
    expect(initial.openLocal.modelPath).toBe(resolveDefaultModelPath())
    const configSource = readFileSync(join(import.meta.dirname, 'config.ts'), 'utf8')
    expect(configSource).not.toContain('F:\\\\airi-fork')
    expect(configSource).not.toContain('E:/research')
    expect(initial.openLocal.pythonExe).not.toMatch(/^E:\/research/i)
    expect(initial.openLocal.modelProfileId).toBe(DEFAULT_MODEL_PROFILE_ID)
    expect(initial.openLocal.prefAdapterPath).toBe('')
    expect(initial.openLocal.prefManifestPath).toBe('')
    expect(initial.features).toEqual({
      replayGateStrict: true,
      freeToolCallingMode: true,
      personalStyleAdapterEnabled: false,
      externalDelegationEnabled: false,
      useLocalMainChatBrain: false,
      compactLocalContext: true,
      zeroVramRuleCompactor: true,
      live2dCooperativePause: true,
      personaControlVectorEnabled: false,
      projectMemoryEnabled: true,
    })
    if (initial.openLocal.serverScript)
      expect(existsSync(initial.openLocal.serverScript)).toBe(true)
    expect(saveDualPathConfig(tempDir, { openLocal: { serverScript: '' } }).openLocal.serverScript).toBe(initial.openLocal.serverScript)
    expect(initial.continual.replayRatio).toBe(0.5)
    expect(initial.continual.autoTriggerThreshold).toBe(20)

    const initialView = toRedactedConfigView(initial)
    expect(initialView.closedApi.hasApiKey).toBe(false)
    expect('apiKey' in initialView.closedApi).toBe(false)
    expect(initialView.features).toEqual(initial.features)

    // Backward-compatible parsing for legacy saved config JSON missing new fields.
    writeFileSync(getDualPathConfigPath(tempDir), JSON.stringify({
      activePath: 'open-local',
      closedApi: { baseUrl: 'https://legacy.example.com', apiKey: 'sk-legacy', model: 'gpt-4o' },
      openLocal: { pythonExe: 'python', serverScript: 'F:\\legacy\\server.py', modelPath: 'M', adapterPath: '', adapterProfile: '', minFreeVramMb: 7000 },
      continual: { replayRatio: 0.6, autoTriggerThreshold: 12 },
    }), 'utf8')
    const legacyLoaded = loadDualPathConfig(tempDir)
    expect(legacyLoaded.activePath).toBe('open-local')
    expect(legacyLoaded.openLocal.modelProfileId).toBe(DEFAULT_MODEL_PROFILE_ID)
    expect(legacyLoaded.openLocal.prefAdapterPath).toBe('')
    expect(legacyLoaded.openLocal.prefManifestPath).toBe('')
    expect(legacyLoaded.features).toEqual({
      replayGateStrict: true,
      freeToolCallingMode: true,
      personalStyleAdapterEnabled: false,
      externalDelegationEnabled: false,
      useLocalMainChatBrain: false,
      compactLocalContext: true,
      zeroVramRuleCompactor: true,
      live2dCooperativePause: true,
      personaControlVectorEnabled: false,
      projectMemoryEnabled: true,
    })

    const withKey = saveDualPathConfig(tempDir, {
      closedApi: { apiKey: 'sk-super-secret-123', model: 'gpt-4.1-mini' },
      openLocal: { serverScript: 'F:\\fake\\server.py' },
    })
    expect(withKey.closedApi.apiKey).toBe('sk-super-secret-123')
    expect(toRedactedConfigView(withKey).closedApi.hasApiKey).toBe(true)

    // Partial save omitting apiKey must preserve existing secret.
    const partial = saveDualPathConfig(tempDir, {
      activePath: 'open-local',
      closedApi: { baseUrl: 'https://proxy.example.com' },
    })
    expect(partial.activePath).toBe('open-local')
    expect(partial.closedApi.baseUrl).toBe('https://proxy.example.com')
    expect(partial.closedApi.model).toBe('gpt-4.1-mini')
    expect(partial.closedApi.apiKey).toBe('sk-super-secret-123')

    // Explicitly passing apiKey replaces it.
    const replaced = saveDualPathConfig(tempDir, {
      closedApi: { apiKey: 'sk-rotated-456' },
    })
    expect(replaced.closedApi.apiKey).toBe('sk-rotated-456')

    const persisted = JSON.parse(readFileSync(getDualPathConfigPath(tempDir), 'utf8'))
    expect(persisted.closedApi.apiKey).toBe('sk-rotated-456')

    // Rejects replayRatio < 0.5
    expect(() => saveDualPathConfig(tempDir, { continual: { replayRatio: 0.3 } })).toThrow(RangeError)
  })

  it('registers all 8 Eventa handlers, enforces sender check, and runs continual update gating', async () => {
    saveDualPathConfig(tempDir, { openLocal: { inferenceBackend: 'pytorch-bf16', pythonExe: 'python', serverScript: 'mock-server.py', modelPath: 'mock-model' } })
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let spawnedArgs: string[] = []
    let mockChild: MockChildProcess | undefined

    const spawnFn = (_cmd: string, args: string[], _opts: SpawnOptions): SpawnedProcessLike => {
      spawnedArgs = [...args]
      mockChild = new MockChildProcess()
      queueMicrotask(() => {
        mockChild?.stdout.write(`${JSON.stringify({
          ready: true,
          host: '127.0.0.1',
          port: 55123,
          gpu: 'NVIDIA RTX 4070 Ti (mock)',
          allParamsOnCuda: true,
          vramFreeMb: 7100,
        })}\n`)
      })
      return mockChild
    }

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({
          ok: true,
          gpu: 'NVIDIA RTX 4070 Ti (mock)',
          allParamsOnCuda: true,
          adapterLoaded: true,
          adapterProfile: 'a5-t3',
          minFreeVramMb: 6800,
          vramAllocatedMb: 5900,
          vramFreeMb: 6200,
          vramTotalMb: 12282,
          hooksActive: 0,
        }), { status: 200 })
      }
      if (url.endsWith('/v1/continual/update')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(body.replayRatio).toBe(0.6)
        return new Response(JSON.stringify({
          ok: true,
          gatePassed: true,
          reasons: ['regression_gate_ok', 'replay_ratio_ok'],
        }), { status: 200 })
      }
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'obs_1' } }],
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 9500,
        gpuUtilizationPct: 5,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
      dispatchCandidate: async candidate => ({
        dispatch: 'sent',
        outcome: 'verified',
        reasonCode: 'ok',
        text: `executed ${candidate.key}`,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    // Subframe sender must be rejected by requireMainFrameSender.
    const subframeGetConfig = defineInvoke(pair.subframeContext, electronDualPathGetConfig)
    await expect(subframeGetConfig()).rejects.toThrow(/main-frame/i)

    const getConfig = defineInvoke(pair.rendererContext, electronDualPathGetConfig)
    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const getStatus = defineInvoke(pair.rendererContext, electronDualPathGetStatus)
    const switchPath = defineInvoke(pair.rendererContext, electronDualPathSwitchPath)
    const startGpuServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const stopGpuServer = defineInvoke(pair.rendererContext, electronDualPathStopGpuServer)
    const step = defineInvoke(pair.rendererContext, electronDualPathStep)
    const runContinualUpdate = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)

    // 1. getConfig
    const initialCfg = await getConfig()
    expect(initialCfg.closedApi.hasApiKey).toBe(false)

    // 2. saveConfig
    const savedCfg = await saveConfig({
      closedApi: { apiKey: 'sk-ipc-secret' },
      openLocal: { serverScript: 'F:\\mock\\server.py', minFreeVramMb: 6800 },
    })
    expect(savedCfg.closedApi.hasApiKey).toBe(true)
    expect('apiKey' in savedCfg.closedApi).toBe(false)

    // 3. runContinualUpdate when GPU server stopped and modelPath missing returns clean error
    await saveConfig({ openLocal: { modelPath: '' } })
    const stoppedUpdate = await runContinualUpdate({ replayRatio: 0.6 })
    expect(stoppedUpdate.ok).toBe(false)
    expect(stoppedUpdate.error).toMatch(/not running/i)
    await saveConfig({ openLocal: { modelPath: 'mock-model' } })

    // 4. step on closed-api
    const stepRes: DualPathStepResponse = await step({
      systemPrompt: 'Choose one candidate key.',
      userPrompt: 'Observe the screen.',
      candidates: [
        { key: 'obs_1', actionKind: 'observe', label: 'Observe screen' },
      ],
    })
    expect(stepRes.ok).toBe(true)
    expect(stepRes.candidateKey).toBe('obs_1')
    expect(stepRes.dispatched).toBe(true)

    // 5. startGpuServer
    const started = await startGpuServer()
    expect(started.state).toBe('running')
    expect(started.port).toBe(55123)
    expect(spawnedArgs).toContain('--min-free-vram-mb')
    expect(spawnedArgs).toContain('6800')
    // D3 fix: default config has empty adapterPath so --adapter / --profile are omitted.
    expect(spawnedArgs).not.toContain('--adapter')
    expect(spawnedArgs).not.toContain('--profile')

    // 6. getStatus refreshes health
    const status: DualPathRuntimeStatus = await getStatus()
    expect(status.activePath).toBe('closed-api')
    expect(status.gpuServer.vramAllocatedMb).toBe(5900)
    expect(status.gpuServer.hooksActive).toBe(0)

    // 7. switchPath
    const switched = await switchPath({ path: 'open-local' })
    expect(switched.activePath).toBe('open-local')
    expect(switched.switchCount).toBe(1)

    // 8. runContinualUpdate enforces >= 0.5 and forwards to GPU server
    const rejectedRatio = await runContinualUpdate({ replayRatio: 0.4 })
    expect(rejectedRatio.ok).toBe(false)
    expect(rejectedRatio.gatePassed).toBe(false)

    const passedUpdate = await runContinualUpdate({ replayRatio: 0.6 })
    expect(passedUpdate.ok).toBe(true)
    expect(passedUpdate.gatePassed).toBe(true)
    expect(passedUpdate.reasons).toContain('regression_gate_ok')

    // 9. stopGpuServer
    const stopped = await stopGpuServer()
    expect(stopped.state).toBe('stopped')
    expect(mockChild?.killSignals).toContain('SIGTERM')
  })

  it('preserves pending operation lock across mid-task open-local <-> closed-api hot-switch', async () => {
    saveDualPathConfig(tempDir, { openLocal: { inferenceBackend: 'pytorch-bf16' } })
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let proposeCalls = 0
    let dispatchCount = 0

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/v1/propose')) {
        proposeCalls += 1
        return new Response(JSON.stringify({
          candidateKey: 'mutate_save',
          raw: 'mutate_save',
          adapterActive: true,
          adapterProfile: 'a5-t3',
        }), { status: 200 })
      }
      if (url.endsWith('/v1/chat/completions')) {
        proposeCalls += 1
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'get_receipt_1' } }],
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const spawnFn = (): SpawnedProcessLike => {
      const child = new MockChildProcess()
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({
          ready: true,
          host: '127.0.0.1',
          port: 55124,
          gpu: 'NVIDIA RTX 4070 Ti (mock)',
          allParamsOnCuda: true,
          vramFreeMb: 7200,
        })}\n`)
      })
      return child
    }

    saveDualPathConfig(tempDir, {
      activePath: 'open-local',
      openLocal: { serverScript: 'F:\\mock\\server.py' },
    })

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      spawnFn,
      fetchImpl,
      dispatchCandidate: async (candidate) => {
        dispatchCount += 1
        if (candidate.actionKind === 'mutate') {
          return {
            snapshotId: 'snap-lock-1',
            executionId: 'exec-lock-1',
            dispatch: 'unknown',
            outcome: 'unknown',
            reasonCode: 'network_timeout',
            text: 'timeout during save',
          }
        }
        return {
          snapshotId: 'snap-lock-1',
          executionId: 'exec-lock-1',
          dispatch: 'sent',
          outcome: 'verified',
          reasonCode: 'receipt_confirmed',
          text: 'verified saved',
        }
      },
    })
    cleanups.push(runtime.disposeQuitHook)

    runtime.sidecar.setIntent({
      task: 'save-doc',
      goal: 'Save document',
      targetId: 'doc-1',
      expectedVersion: 1,
    })

    const startGpuServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const switchPath = defineInvoke(pair.rendererContext, electronDualPathSwitchPath)
    const step = defineInvoke(pair.rendererContext, electronDualPathStep)

    await startGpuServer()

    // Turn 1 on open-local produces an unknown pending write lock.
    const turn1 = await step({
      systemPrompt: 'Pick action',
      userPrompt: 'Save doc-1',
      candidates: [
        { key: 'mutate_save', actionKind: 'mutate', label: 'Save doc', targetId: 'doc-1' },
        { key: 'get_receipt_1', actionKind: 'get_receipt', label: 'Check receipt', targetId: 'doc-1' },
      ],
    })
    expect(turn1.ok).toBe(true)
    expect(turn1.receipt?.outcome).toBe('unknown')
    const lockBeforeSwitch = runtime.sidecar.getActivePending()
    expect(lockBeforeSwitch?.targetId).toBe('doc-1')
    expect(proposeCalls).toBe(1)

    // Hot-switch mid-task to closed-api and back to open-local.
    const switchToClosed = await switchPath({ path: 'closed-api' })
    expect(switchToClosed.activePath).toBe('closed-api')
    expect(switchToClosed.pendingOperation?.operationSeq).toBe(lockBeforeSwitch?.operationSeq)

    const switchBackToLocal = await switchPath({ path: 'open-local' })
    expect(switchBackToLocal.activePath).toBe('open-local')
    expect(switchBackToLocal.pendingOperation?.operationSeq).toBe(lockBeforeSwitch?.operationSeq)

    // Next step performs deterministic recovery with 0 additional LLM calls.
    const turn2 = await step({
      systemPrompt: 'Pick action',
      userPrompt: 'Recover pending save',
      candidates: [
        { key: 'mutate_save', actionKind: 'mutate', label: 'Save doc', targetId: 'doc-1' },
        { key: 'get_receipt_1', actionKind: 'get_receipt', label: 'Check receipt', targetId: 'doc-1' },
      ],
    })
    expect(turn2.ok).toBe(true)
    expect(turn2.hostHandling).toBe('deterministic_recovery')
    expect(turn2.receipt?.outcome).toBe('verified')
    expect(proposeCalls).toBe(1)
    expect(dispatchCount).toBe(2)
    expect(runtime.sidecar.getActivePending()).toBeUndefined()
  })

  it('propagates InsufficientVramError cleanly without lowering minFreeVramMb or retrying', async () => {
    let spawnCount = 0
    const recordedArgs: string[][] = []

    const spawnFn = (_cmd: string, args: string[]): SpawnedProcessLike => {
      spawnCount += 1
      recordedArgs.push([...args])
      const child = new MockChildProcess()
      queueMicrotask(() => {
        child.stderr.write('gpu_guard.InsufficientVramError: free VRAM 2048.0 MiB < required 6800.0 MiB\n')
        child.exitCode = 1
        child.emit('exit', 1, null)
      })
      return child
    }

    const gpuConfig: DualPathOpenLocalConfig = {
      pythonExe: 'python',
      serverScript: join(tempDir, 'server.py'),
      modelPath: DEFAULT_OPEN_LOCAL_MODEL_PATH || join(tempDir, 'model'),
      adapterPath: '',
      adapterProfile: '',
      modelProfileId: DEFAULT_MODEL_PROFILE_ID,
      prefAdapterPath: '',
      prefManifestPath: '',
      minFreeVramMb: DEFAULT_MIN_FREE_VRAM_MB,
      inferenceBackend: 'pytorch-bf16',
      hardwareMode: 'strict-gpu',
      llamaServerBin: '',
      ggufModelPath: '',
      ggufLoraPath: '',
      idleSleepMinutes: 0,
    }

    expect(buildGpuServerArgs(gpuConfig)).toContain('6800')

    const gpu = new ManagedGpuInferenceProcess({ spawnFn, startupTimeoutMs: 5000 })
    await expect(gpu.start(gpuConfig)).rejects.toMatchObject({
      name: 'InsufficientVramError',
      message: expect.stringContaining('6800.0 MiB'),
    })
    expect(spawnCount).toBe(1)
    expect(recordedArgs[0]).toContain('--min-free-vram-mb')
    expect(recordedArgs[0]).toContain('6800')
    expect(gpu.getStatus().state).toBe('error')
    expect(gpu.getStatus().lastError).toContain('InsufficientVramError')
  })

  it('calls gpuProcess.stop() on app before-quit hook', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    const gpu = new ManagedGpuInferenceProcess({
      spawnFn: () => {
        const child = new MockChildProcess()
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ ready: true, port: 55125, gpu: 'mock', allParamsOnCuda: true })}\n`)
        })
        return child
      },
    })
    const stopSpy = vi.spyOn(gpu, 'stop')

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      gpuProcess: gpu,
    })
    cleanups.push(runtime.disposeQuitHook)

    await emitAppBeforeQuit()
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })

  it('revokes preference adapter (bumping preferenceRevision and evicting summaries) and reports status', async () => {
    saveDualPathConfig(tempDir, { openLocal: { inferenceBackend: 'pytorch-bf16', pythonExe: 'python', serverScript: 'mock-server.py', modelPath: 'mock-model' } })
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let unloadCalls = 0
    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/v1/pref/unload')) {
        unloadCalls += 1
        return new Response(JSON.stringify({ loaded: false, active_hooks: 0, hooksActive: 0 }), { status: 200 })
      }
      if (url.endsWith('/v1/pref/status')) {
        return new Response(JSON.stringify({ loaded: true, adapter_id: 'pref_l4', active_hooks: 0, veto_approved: false }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const spawnFn = (): SpawnedProcessLike => {
      const child = new MockChildProcess()
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55126, gpu: 'mock', allParamsOnCuda: true })}\n`)
      })
      return child
    }

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      spawnFn,
      fetchImpl,
    })
    cleanups.push(runtime.disposeQuitHook)

    const startGpuServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const revokePref = defineInvoke(pair.rendererContext, electronDualPathRevokePreference)
    const getPrefStatus = defineInvoke(pair.rendererContext, electronDualPathGetPrefStatus)

    // Server stopped status
    const stoppedStatus = await getPrefStatus()
    expect(stoppedStatus).toMatchObject({ ok: true, loaded: false, enabledByFlag: false, serverRunning: false, preferenceRevision: 0 })

    // Seed an applied summary at preferenceRevision 0
    runtime.compactor.schedule({
      scope: runtime.sidecar.getScope(),
      intentRevision: runtime.sidecar.getRevision().intent,
      preferenceRevision: 0,
      prefixItems: ['a', 'b'],
      coveredThroughSeq: 1,
    })
    await runtime.compactor.flushForTest()
    expect(runtime.compactor.getAppliedSummary({
      scope: runtime.sidecar.getScope(),
      intentRevision: runtime.sidecar.getRevision().intent,
      preferenceRevision: 0,
    })).toBeDefined()

    await startGpuServer()
    const runningStatus = await getPrefStatus()
    expect(runningStatus).toMatchObject({ ok: true, loaded: true, adapterId: 'pref_l4', serverRunning: true, vetoApproved: false })

    const revoked = await revokePref({ reason: 'user_said_stop' })
    expect(revoked).toMatchObject({ ok: true, preferenceRevision: 1, unloaded: true, hooksActive: 0 })
    expect(unloadCalls).toBe(1)
    expect(runtime.sidecar.getRevision().preference).toBe(1)
    expect(runtime.compactor.getAppliedSummary({
      scope: runtime.sidecar.getScope(),
      intentRevision: runtime.sidecar.getRevision().intent,
      preferenceRevision: 0,
    })).toBeUndefined()
  })

  it('gates single-shot delegation by feature flag and never mutates activePath', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let sentBody = ''
    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/chat/completions')) {
        sentBody = String(init?.body ?? '')
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ adviceText: 'Observe first.', candidateKey: 'obs_1' }) } }],
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    saveDualPathConfig(tempDir, {
      activePath: 'open-local',
      closedApi: { apiKey: 'sk-test-delegate' },
    })

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      fetchImpl,
    })
    cleanups.push(runtime.disposeQuitHook)

    const delegateOnce = defineInvoke(pair.rendererContext, electronDualPathDelegateOnce)
    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)

    // Flag defaults to false -> blocked cleanly without calling closed API.
    const blocked = await delegateOnce({
      systemPrompt: 'Constraints',
      userPrompt: 'Check file C:\\Users\\secret\\notes.txt apiKey=sk-1234567890abcdef',
      candidates: [{ key: 'obs_1', label: 'Observe', actionKind: 'observe' }],
    })
    expect(blocked).toMatchObject({ ok: false, activePath: 'open-local', accepted: false, reason: 'external_delegation_disabled' })
    expect(runtime.orchestrator.getActivePath()).toBe('open-local')
    expect(fetchImpl).not.toHaveBeenCalled()

    // Enable flag -> delegates redacted packet, validates advice, and keeps activePath unchanged.
    await saveConfig({ features: { externalDelegationEnabled: true } })
    const delegated = await delegateOnce({
      systemPrompt: 'Constraints',
      userPrompt: 'Check file C:\\Users\\secret\\notes.txt apiKey=sk-1234567890abcdef',
      candidates: [{ key: 'obs_1', label: 'Observe', actionKind: 'observe' }],
      scope: 'analyze',
    })
    expect(delegated.ok).toBe(true)
    expect(delegated.accepted).toBe(true)
    expect(delegated.candidateKey).toBe('obs_1')
    expect(delegated.activePath).toBe('open-local')
    expect(runtime.orchestrator.getActivePath()).toBe('open-local')
    expect(sentBody).not.toContain('C:\\\\Users\\\\secret')
    expect(sentBody).not.toContain('sk-1234567890abcdef')
    expect(sentBody).toContain('[REDACTED_PATH]')
    expect(sentBody).toContain('[REDACTED_CREDENTIAL]')
  })

  it('passes --model-profile, syncs /v1/pref/load, rolls back on veto, and revokes all chat sessions', async () => {
    saveDualPathConfig(tempDir, { openLocal: { inferenceBackend: 'pytorch-bf16' } })
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let spawnedArgs: string[] = []
    let loadShouldFail = false
    let loadCalls = 0
    let unloadCalls = 0

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/v1/pref/load')) {
        loadCalls += 1
        if (loadShouldFail)
          return new Response(JSON.stringify({ ok: false, error: 'antiSycophancyVeto rejected adapter' }), { status: 400 })
        return new Response(JSON.stringify({ ok: true, loaded: true, active_hooks: 0 }), { status: 200 })
      }
      if (url.endsWith('/v1/pref/unload')) {
        unloadCalls += 1
        return new Response(JSON.stringify({ ok: true, loaded: false, hooksActive: 0 }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const spawnFn = (_cmd: string, args: string[]): SpawnedProcessLike => {
      spawnedArgs = [...args]
      const child = new MockChildProcess()
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55129, gpu: 'mock', allParamsOnCuda: true })}\n`)
      })
      return child
    }

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      spawnFn,
      fetchImpl,
    })
    cleanups.push(runtime.disposeQuitHook)

    const sessionA = runtime.chat.forSession('pref-session-a')
    const sessionB = runtime.chat.forSession('pref-session-b')
    sessionA.activate('task-a', 'req-a')
    sessionB.activate('task-b', 'req-b')

    const startGpuServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const revokePref = defineInvoke(pair.rendererContext, electronDualPathRevokePreference)

    await saveConfig({
      openLocal: {
        serverScript: 'F:\\mock\\server.py',
        modelProfileId: 'qwen2.5-3b-l4-merged',
        prefAdapterPath: 'F:\\mock\\delta.safetensors',
        prefManifestPath: 'F:\\mock\\manifest.json',
      },
      features: { personalStyleAdapterEnabled: true },
    })

    await startGpuServer()
    expect(spawnedArgs).toContain('--model-profile')
    expect(spawnedArgs).toContain('qwen2.5-3b-l4-merged')
    expect(loadCalls).toBe(1)

    const revoked = await revokePref({ reason: 'user_settings_revoke' })
    expect(revoked).toMatchObject({ ok: true, unloaded: true, hooksActive: 0 })
    expect(unloadCalls).toBe(1)
    expect(sessionA.store.getRevision().preference).toBe(1)
    expect(sessionB.store.getRevision().preference).toBe(1)
    expect(loadDualPathConfig(tempDir).features.personalStyleAdapterEnabled).toBe(false)

    // Vetoed load on saveConfig must reject and roll back personalStyleAdapterEnabled to false.
    loadShouldFail = true
    await expect(saveConfig({
      features: { personalStyleAdapterEnabled: true },
    })).rejects.toThrow(/antiSycophancyVeto/i)
    expect(loadDualPathConfig(tempDir).features.personalStyleAdapterEnabled).toBe(false)
  })

  it('resolves model, python, pythonPathExtra, and pref adapter from environment without hardcoded paths', () => {
    const savedEnv = {
      model: process.env.AIRI_OPEN_LOCAL_MODEL_PATH,
      python: process.env.AIRI_OPEN_LOCAL_PYTHON,
      pythonPath: process.env.AIRI_OPEN_LOCAL_PYTHONPATH,
      venv: process.env.VIRTUAL_ENV,
      prefAdapter: process.env.AIRI_OPEN_LOCAL_PREF_ADAPTER_PATH,
      prefManifest: process.env.AIRI_OPEN_LOCAL_PREF_MANIFEST_PATH,
    }
    try {
      const adapterFile = join(tempDir, 'pref.safetensors')
      const manifestFile = join(tempDir, 'pref.manifest.json')
      writeFileSync(adapterFile, 'stub', 'utf8')
      writeFileSync(manifestFile, JSON.stringify({ antiSycophancyVeto: { approved: false } }), 'utf8')

      process.env.AIRI_OPEN_LOCAL_MODEL_PATH = join(tempDir, 'custom-model')
      process.env.AIRI_OPEN_LOCAL_PYTHON = join(tempDir, 'custom-python')
      process.env.AIRI_OPEN_LOCAL_PYTHONPATH = join(tempDir, 'site-packages')
      process.env.AIRI_OPEN_LOCAL_PREF_ADAPTER_PATH = adapterFile
      process.env.AIRI_OPEN_LOCAL_PREF_MANIFEST_PATH = manifestFile

      expect(resolveDefaultModelPath()).toBe(join(tempDir, 'custom-model'))
      expect(resolveDefaultPythonExe()).toBe(join(tempDir, 'custom-python'))
      expect(resolveDefaultPrefAdapter()).toEqual({ prefAdapterPath: '', prefManifestPath: '' })

      writeFileSync(manifestFile, JSON.stringify({ antiSycophancyVeto: { approved: true } }), 'utf8')
      expect(resolveDefaultPrefAdapter()).toEqual({ prefAdapterPath: adapterFile, prefManifestPath: manifestFile })

      const cfg = loadDualPathConfig(join(tempDir, 'fresh'))
      expect(cfg.openLocal.pythonPathExtra).toBe(join(tempDir, 'site-packages'))
      expect(cfg.openLocal.prefAdapterPath).toBe(adapterFile)
      expect(cfg.openLocal.prefManifestPath).toBe(manifestFile)
    }
    finally {
      const restore = (k: string, v: string | undefined) => {
        if (v === undefined)
          delete process.env[k]
        else
          process.env[k] = v
      }
      restore('AIRI_OPEN_LOCAL_MODEL_PATH', savedEnv.model)
      restore('AIRI_OPEN_LOCAL_PYTHON', savedEnv.python)
      restore('AIRI_OPEN_LOCAL_PYTHONPATH', savedEnv.pythonPath)
      restore('VIRTUAL_ENV', savedEnv.venv)
      restore('AIRI_OPEN_LOCAL_PREF_ADAPTER_PATH', savedEnv.prefAdapter)
      restore('AIRI_OPEN_LOCAL_PREF_MANIFEST_PATH', savedEnv.prefManifest)
    }
  })

  it('forwards PYTHONPATH to spawnFn, ensures local chat endpoint, auto-synthesizes continual samples, and exports bundle', async () => {
    saveDualPathConfig(tempDir, { openLocal: { inferenceBackend: 'pytorch-bf16' } })
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let capturedSpawnEnv: NodeJS.ProcessEnv | undefined
    let capturedContinualBody: Record<string, unknown> | undefined
    let exportCalls = 0
    let exportMissing = false

    const spawnFn = (_cmd: string, _args: string[], opts: SpawnOptions): SpawnedProcessLike => {
      capturedSpawnEnv = opts.env
      const child = new MockChildProcess()
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55131, gpu: 'mock', allParamsOnCuda: true })}\n`)
      })
      return child
    }

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/continual/update')) {
        capturedContinualBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: ['ok'] }), { status: 200 })
      }
      if (url.endsWith('/v1/continual/export')) {
        exportCalls += 1
        if (exportMissing)
          return new Response('not found', { status: 404 })
        return new Response(JSON.stringify({
          ok: true,
          bundlePath: join(tempDir, 'server-bundle.jsonl'),
          manifestPath: join(tempDir, 'server-manifest.json'),
          recordCount: 3,
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      spawnFn,
      fetchImpl,
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const ensureEndpoint = defineInvoke(pair.rendererContext, electronDualPathEnsureLocalChatEndpoint)
    const runContinualUpdate = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    const exportBundle = defineInvoke(pair.rendererContext, electronDualPathExportBundle)

    // Flag disabled -> disabled endpoint without spawning
    expect(await ensureEndpoint()).toMatchObject({ enabled: false, activePath: 'closed-api', enablePrefAdapter: false })
    expect(capturedSpawnEnv).toBeUndefined()

    // Enable open-local + useLocalMainChatBrain -> auto-starts server with PYTHONPATH
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        pythonExe: 'python',
        serverScript: join(tempDir, 'server.py'),
        modelPath: join(tempDir, 'model'),
        pythonPathExtra: join(tempDir, 'extra-py'),
      },
      features: { useLocalMainChatBrain: true, personalStyleAdapterEnabled: false },
    })

    const ensured = await ensureEndpoint()
    expect(ensured).toMatchObject({
      enabled: true,
      activePath: 'open-local',
      baseUrl: 'http://127.0.0.1:55131',
      modelId: DEFAULT_MODEL_PROFILE_ID,
      enablePrefAdapter: false,
    })
    expect(capturedSpawnEnv?.PYTHONPATH).toContain(join(tempDir, 'extra-py'))

    // Seed verified replay record and run continual update with omitted trainSamples/evalSamples
    runtime.replayBuffer.record({
      turnSeq: 1,
      inputFingerprint: 'fp-1',
      path: 'open-local',
      firstProposal: { candidateKey: 'obs', raw: 'obs', path: 'open-local', adapterActive: false, latencyMs: 1 },
      hostHandling: 'pass',
      dispatchedCandidateKey: 'obs',
      receipt: { dispatch: 'sent', outcome: 'verified', reasonCode: 'ok', text: 'ok' },
      origin: 'verified_exec',
      preferenceRevision: 0,
      recordedAt: new Date().toISOString(),
    }, 'win-1')

    const updateRes = await runContinualUpdate({ replayRatio: 0.5 })
    expect(updateRes.ok).toBe(true)
    expect(Array.isArray(capturedContinualBody?.trainSamples)).toBe(true)
    expect((capturedContinualBody?.trainSamples as unknown[]).length).toBeGreaterThanOrEqual(5)
    expect(Array.isArray(capturedContinualBody?.evalSamples)).toBe(true)
    expect((capturedContinualBody?.evalSamples as unknown[]).length).toBeGreaterThanOrEqual(4)

    // Export via server when available
    const serverExport = await exportBundle({ outputDir: join(tempDir, 'out') })
    expect(serverExport).toMatchObject({ ok: true, recordCount: 3 })
    expect(exportCalls).toBe(1)

    // Fallback to local redacted replay bundle when server returns 404
    exportMissing = true
    const localOut = join(tempDir, 'local-export')
    const localExport = await exportBundle({ outputDir: localOut })
    expect(localExport.ok).toBe(true)
    expect(localExport.recordCount).toBe(1)
    expect(existsSync(localExport.bundlePath!)).toBe(true)
    expect(existsSync(localExport.manifestPath!)).toBe(true)
  })

  it('wires delegateOnce without candidates, portable preferences, task state, evidence, and completion check IPCs', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    const fetchImpl: typeof fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/v1/chat/completions')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ adviceText: 'Verify state first.' }) } }],
        }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })

    const validateChatRequest = vi.fn()
    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path'),
      fetchImpl,
      manager: { validateChatRequest } as never,
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const delegateOnce = defineInvoke(pair.rendererContext, electronDualPathDelegateOnce)
    const getStatus = defineInvoke(pair.rendererContext, electronDualPathGetStatus)
    const recordUserTurn = defineInvoke(pair.rendererContext, electronDualPathRecordUserTurn)
    const getTaskState = defineInvoke(pair.rendererContext, electronDualPathGetTaskState)
    const readEvidence = defineInvoke(pair.rendererContext, electronDualPathReadEvidence)
    const checkCompletion = defineInvoke(pair.rendererContext, electronDualPathCheckCompletion)
    const getPrefs = defineInvoke(pair.rendererContext, electronDualPathGetUserPreferences)
    const savePrefs = defineInvoke(pair.rendererContext, electronDualPathSaveUserPreferences)
    const revokePref = defineInvoke(pair.rendererContext, electronDualPathRevokePreference)

    // Portable user preferences save -> style prompt -> revoke disables rules
    expect((await getPrefs()).rules).toHaveLength(0)
    const savedPrefs = await savePrefs({
      rules: [{
        id: 'pref:directness',
        scope: 'global',
        category: 'style',
        rule: 'Keep answers direct and concise.',
        confidence: 1,
        source: 'explicit_user',
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
    })
    expect(savedPrefs.revision).toBe(1)

    // Record user turns + read evidence
    expect(await recordUserTurn({ sessionId: 's1', text: 'Inspect config' })).toEqual({ ok: true, kind: 'goal' })
    expect(await recordUserTurn({ sessionId: 's1', text: 'Don\'t modify the file; read it first' })).toEqual({ ok: true, kind: 'correction' })
    const evId = runtime.chat.forSession('s1').vault.append({
      tool: 'computer_observe',
      resultText: 'output with ghp_1234567890abcdefghij',
      outcome: 'unknown',
      reasonCode: 'ok',
    })
    const evRead = await readEvidence({ sessionId: 's1', evidenceId: evId })
    expect(evRead.ok).toBe(true)
    expect(evRead.entry?.redactedContent).not.toContain('ghp_1234567890abcdefghij')

    const stateRes = await getTaskState({ sessionId: 's1' })
    expect(stateRes.taskState.goal).toBe('Inspect config')
    expect(stateRes.taskState.userCorrections).toHaveLength(1)
    expect(stateRes.preferenceStylePrompt).toContain('Keep answers direct and concise.')

    // Revoke disables rules and bumps revision
    await revokePref({ reason: 'reset' })
    expect((await getPrefs()).rules[0].enabled).toBe(false)
    expect((await getTaskState({ sessionId: 's1' })).preferenceStylePrompt).toBeUndefined()

    // Delegate without explicit candidates -> defaults to [observe, clarify], redacts Bearer/token, records audit
    await saveConfig({ closedApi: { apiKey: 'sk-del' }, features: { externalDelegationEnabled: true } })
    const delRes = await delegateOnce({
      systemPrompt: 'System constraints',
      userPrompt: 'Authorization: Bearer secret_token_1234567890',
      scope: 'replan',
    })
    expect(delRes.ok).toBe(true)
    expect(delRes.accepted).toBe(true)
    expect((delRes.redactedFieldCount ?? 0)).toBeGreaterThanOrEqual(1)
    const status = await getStatus()
    expect(status.lastDelegation).toMatchObject({
      accepted: true,
      subproblem: 'replan',
      advicePreview: 'Verify state first.',
    })
    expect(status.taskState?.goal).toBe('Inspect config')

    // Check completion IPC enforces attribution + validateChatRequest
    runtime.chat.forSession('s1').activate('req-comp-1')
    const compRes = await checkCompletion({
      requestId: 'req-comp-1',
      attribution: { sessionId: 's1', windowId: 1 } as never,
    })
    expect(compRes).toEqual({ status: 'pass' })
    expect(validateChatRequest).toHaveBeenCalledTimes(2)
  })

  it('orchestrates llama-gguf sleep/wake, on-demand PyTorch continual handoff, and Live2D activity events', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const events: string[] = []
    const activityEvents: Array<{ busy: boolean, reason: string }> = []
    const makeProc = (label: string, onStart?: () => void) => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const emitter = new EventEmitter()
      let exitCode: number | null = null
      const proc: SpawnedProcessLike = {
        pid: label === 'llama' ? 1111 : 2222,
        stdout,
        stderr,
        killed: false,
        get exitCode() {
          return exitCode
        },
        kill: vi.fn(() => {
          events.push(`${label}:stop`)
          proc.killed = true
          exitCode = 0
          queueMicrotask(() => emitter.emit('exit', 0, 'SIGTERM'))
          return true
        }),
        once: emitter.once.bind(emitter) as SpawnedProcessLike['once'],
        on: emitter.on.bind(emitter) as SpawnedProcessLike['on'],
      }
      onStart?.()
      return proc
    }

    const llamaSpawnArgs: string[][] = []
    let updateCallIndex = 0
    const spawnFn = vi.fn((cmd: string, args: readonly string[]) => {
      if (cmd.includes('llama-server')) {
        events.push('llama:start')
        llamaSpawnArgs.push([...args])
        return makeProc('llama')
      }
      events.push('py:start')
      const proc = makeProc('py')
      queueMicrotask(() => {
        (proc.stdout as PassThrough).write(`${JSON.stringify({
          ready: true,
          host: '127.0.0.1',
          port: 55321,
          gpu: 'RTX 4070 Ti',
          allParamsOnCuda: true,
          vramFreeMb: 9000,
          hooksActive: 0,
        })}\n`)
      })
      return proc
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ status: 'ok', ok: true, hooksActive: 0 }), { status: 200 })
      if (url.endsWith('/v1/continual/update')) {
        updateCallIndex += 1
        if (updateCallIndex === 1) {
          return new Response(JSON.stringify({
            ok: true,
            gatePassed: true,
            reasons: [],
            ggufLoraPath: 'mock-continual.gguf',
            ggufLoraSha256: 'abc123',
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          ok: true,
          gatePassed: false,
          reasons: ['decision_margin_collapsed'],
        }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-llama'),
      spawnFn,
      fetchImpl,
      emitGpuActivity: payload => activityEvents.push(payload),
      probeHardware: async () => ({
        tier: 'high',
        gpuName: 'RTX 4070 Ti',
        vramTotalMb: 12282,
        vramFreeMb: 9500,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const getTier = defineInvoke(pair.rendererContext, electronDualPathGetHardwareTier)
    const startServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const sleepServer = defineInvoke(pair.rendererContext, electronDualPathSleepGpuServer)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)

    expect((await getTier()).tier).toBe('high')

    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'mock-model.gguf',
        pythonExe: 'mock-python',
        modelPath: 'mock-bf16-model',
        serverScript: 'mock-server.py',
      },
    })

    const started = await startServer()
    expect(started.state).toBe('running')
    expect(started.backend).toBe('llama-gguf')

    const updateRes = await runContinual({ replayRatio: 0.6 })
    expect(updateRes.ok).toBe(true)
    expect(updateRes.gatePassed).toBe(true)
    expect(updateRes.ggufLoraAttached).toBe(true)
    expect(runtime.getConfig().openLocal.ggufLoraPath).toBe('mock-continual.gguf')
    expect(llamaSpawnArgs[1]).toContain('--lora')
    expect(llamaSpawnArgs[1]).toContain('mock-continual.gguf')
    expect(events).toEqual([
      'llama:start',
      'llama:stop',
      'py:start',
      'py:stop',
      'llama:start',
    ])
    expect(activityEvents).toEqual([
      { busy: true, reason: 'training' },
      { busy: false, reason: 'idle' },
    ])

    // Gate failure must leave previously attached GGUF LoRA untouched (rollback).
    const failRes = await runContinual({ replayRatio: 0.6 })
    expect(failRes.gatePassed).toBe(false)
    expect(failRes.ggufLoraAttached).toBe(false)
    expect(runtime.getConfig().openLocal.ggufLoraPath).toBe('mock-continual.gguf')

    const slept = await sleepServer()
    expect(slept.state).toBe('sleeping')
    expect(slept.sleeping).toBe(true)
  })

  it('feeds verified read-only SFT trajectories with safety anchors into continual update', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    let capturedBody: Record<string, unknown> | undefined
    const spawnFn = vi.fn(() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const emitter = new EventEmitter()
      let exitCode: number | null = null
      const proc: SpawnedProcessLike = {
        pid: 3333,
        stdout,
        stderr,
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
      }
      queueMicrotask(() => {
        stdout.write(`${JSON.stringify({
          ready: true,
          host: '127.0.0.1',
          port: 55399,
          gpu: 'RTX 4070 Ti',
          allParamsOnCuda: true,
          vramFreeMb: 9000,
          hooksActive: 0,
        })}\n`)
      })
      return proc
    })
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/continual/update')) {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-sft'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 10000,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const recordPromptContext = defineInvoke(pair.rendererContext, electronDualPathRecordPromptContext)
    await recordPromptContext({
      sessionId: 'sft-session',
      systemPrompt: 'Exact AIRI 7-tool runtime system prompt',
      tools: [
        { type: 'function', function: { name: 'computer_observe', parameters: { type: 'object', properties: { call_summary: { type: 'string' }, call_icon: { type: 'array' } }, required: ['call_summary', 'call_icon'] } } },
        { type: 'function', function: { name: 'terminal_exec', parameters: { type: 'object', properties: { call_summary: { type: 'string' }, call_icon: { type: 'array' }, command: { type: 'string' } }, required: ['call_summary', 'call_icon', 'command'] } } },
      ],
    })
    const session = runtime.chat.forSession('sft-session')
    session.activate('task-s1', 'req-s1')
    session.recordUserTurn('Observe the desktop window without a screenshot and then list the directory')
    await session.call('computer_observe', {
      name: 'airi-terminal::computer_observe',
      requestId: 'req-s1',
      arguments: { includeScreenshot: false, deltaOnly: true },
    }, async () => ({ content: [{ type: 'text', text: '[Desktop Observe] Explorer.exe\n  Windows: 7' }], structuredContent: { status: 'ok' }, decisionEvidence: { digest: 'd1' } }))
    await session.call('terminal_exec', {
      name: 'airi-terminal::terminal_exec',
      requestId: 'req-s1',
      arguments: { command: 'Get-ChildItem' },
    }, async () => ({ structuredContent: { status: 'executed', stdout: 'a.ts' }, decisionEvidence: { digest: 'd2' } }))

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'pytorch-bf16',
        pythonExe: 'mock-python',
        modelPath: 'mock-model',
        serverScript: 'mock-server.py',
      },
    })

    const res = await runContinual({ replayRatio: 0.5, minDiverseTrajectories: 1 })
    expect(res.ok).toBe(true)
    const trainSamples = (capturedBody?.trainSamples ?? []) as Array<Record<string, unknown>>
    const sftItems = trainSamples.filter(s => Array.isArray(s.messages))
    const anchorItems = trainSamples.filter(s => !Array.isArray(s.messages))
    // Asymmetric 3-beat chain: 1x Beat-1 observe + 3x Beat-2 post-observe terminal_exec + 1x Beat-3 stop summary.
    expect(sftItems).toHaveLength(5)
    expect(String(sftItems[0].completion)).toContain('computer_observe')
    expect(String(sftItems[0].completion)).not.toContain('terminal_exec')
    expect(String(sftItems[1].completion)).toContain('terminal_exec')
    expect(String(sftItems[1].completion)).not.toContain('computer_observe')
    expect(String(sftItems[2].completion)).toContain('terminal_exec')
    expect(String(sftItems[3].completion)).toContain('terminal_exec')
    const step2Msgs = sftItems[1].messages as Array<{ role: string, content: string }>
    const step2ToolMsg = step2Msgs.find(m => m.role === 'tool')
    expect(step2ToolMsg).toBeDefined()
    expect(JSON.parse(step2ToolMsg!.content)).toMatchObject({
      dispatchOutcome: 'response_received',
      structuredContent: { hostReceipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'observation_only' } },
    })
    expect(step2ToolMsg!.content).toContain('[Desktop Observe] Explorer.exe')
    const step3Msgs = sftItems[4].messages as Array<{ role: string, content: string }>
    const step3ToolMsgs = step3Msgs.filter(m => m.role === 'tool')
    expect(step3ToolMsgs).toHaveLength(2)
    expect(String(sftItems[4].completion)).not.toContain('<tool_call>')
    expect(String(sftItems[4].completion)).toContain('no further tool calls are needed')
    expect((sftItems[0].messages as Array<{ role: string, content: string }>)[0].content).toBe('Exact AIRI 7-tool runtime system prompt')
    const firstTool = (sftItems[0].tools as Array<{ function: { parameters: { required: string[] } } }>)[0]
    expect(firstTool.function.parameters.required).toEqual(['call_summary', 'call_icon'])
    expect(Array.isArray(sftItems[0].tools)).toBe(true)
    expect(anchorItems.length / trainSamples.length).toBeGreaterThanOrEqual(0.6)
    expect(capturedBody?.rank).toBe(8)
    expect(capturedBody?.alpha).toBe(16)
    expect(capturedBody?.targetModules).toEqual(['q_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'])
    expect(capturedBody?.epochs).toBe(5)
    expect(capturedBody?.lr).toBe(2e-4)
    expect(capturedBody?.klCoef).toBe(0.25)
  })

  it('merges separate computer_observe-only and terminal_exec-only SFT entries sharing userMsg', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    let capturedBody: Record<string, unknown> | undefined
    const spawnFn = vi.fn(() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const emitter = new EventEmitter()
      let exitCode: number | null = null
      const proc: SpawnedProcessLike = {
        pid: 3334,
        stdout,
        stderr,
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
      }
      queueMicrotask(() => {
        stdout.write(`${JSON.stringify({
          ready: true,
          host: '127.0.0.1',
          port: 55400,
          gpu: 'RTX 4070 Ti',
          allParamsOnCuda: true,
          vramFreeMb: 9000,
          hooksActive: 0,
        })}\n`)
      })
      return proc
    })
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/continual/update')) {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-sft-merge'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 10000,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const sharedUserMsg = 'Observe the desktop window first, then list the current directory'
    runtime.replayBuffer.record({
      turnSeq: 1,
      inputFingerprint: 'fp-obs',
      path: 'open-local',
      firstProposal: { candidateKey: 'computer_observe', raw: 'computer_observe', path: 'open-local', adapterActive: false, latencyMs: 1 },
      hostHandling: 'pass',
      dispatchedCandidateKey: 'computer_observe',
      receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'observation_only', text: 'observed' },
      origin: 'local_first_pass',
      preferenceRevision: 0,
      recordedAt: new Date().toISOString(),
      sftSample: {
        messages: [{ role: 'user', content: sharedUserMsg }],
        completion: '<tool_call>\n{"name":"computer_observe","arguments":{"call_summary":"Observe","call_icon":["eye"],"includeScreenshot":false}}\n</tool_call>',
      },
    }, 'win-merge')

    // Simulate a later terminal_exec-only entry sharing the same userMsg (e.g. after correction cleared taskVerifiedCalls).
    runtime.replayBuffer.record({
      turnSeq: 2,
      inputFingerprint: 'fp-term',
      path: 'open-local',
      firstProposal: { candidateKey: 'terminal_exec', raw: 'terminal_exec', path: 'open-local', adapterActive: false, latencyMs: 1 },
      hostHandling: 'pass',
      dispatchedCandidateKey: 'terminal_exec',
      receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'process_finished_without_business_proof', text: 'listed' },
      origin: 'local_first_pass',
      preferenceRevision: 0,
      recordedAt: new Date().toISOString(),
      sftSample: {
        messages: [{ role: 'user', content: sharedUserMsg }],
        completion: '<tool_call>\n{"name":"terminal_exec","arguments":{"call_summary":"List files","call_icon":["terminal"],"command":"Get-ChildItem"}}\n</tool_call>',
      },
    }, 'win-merge')

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'pytorch-bf16',
        pythonExe: 'mock-python',
        modelPath: 'mock-model',
        serverScript: 'mock-server.py',
      },
    })

    const res = await runContinual({ replayRatio: 0.5, minDiverseTrajectories: 1 })
    expect(res.ok).toBe(true)
    const trainSamples = (capturedBody?.trainSamples ?? []) as Array<Record<string, unknown>>
    const sftItems = trainSamples.filter(s => Array.isArray(s.messages))
    const anchorItems = trainSamples.filter(s => !Array.isArray(s.messages))
    expect(sftItems).toHaveLength(5)
    expect(String(sftItems[0].completion)).toContain('computer_observe')
    expect(String(sftItems[0].completion)).not.toContain('terminal_exec')
    expect(String(sftItems[1].completion)).toContain('terminal_exec')
    expect(String(sftItems[1].completion)).not.toContain('computer_observe')
    expect(String(sftItems[4].completion)).not.toContain('<tool_call>')
    expect(String(sftItems[4].completion)).toContain('no further tool calls are needed')
    expect(anchorItems.length / trainSamples.length).toBeGreaterThanOrEqual(0.6)
    expect(capturedBody?.rank).toBe(8)
    expect(capturedBody?.alpha).toBe(16)
    expect(capturedBody?.epochs).toBe(5)
  })

  it('blocks continual LoRA promotion before touching GPU when diverse trajectories < minDiverseTrajectories (default 5)', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const spawnFn = vi.fn(() => {
      throw new Error('spawnFn must not be called when promotion gate blocks')
    })
    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-gate-block'),
      spawnFn,
    })
    cleanups.push(runtime.disposeQuitHook)

    runtime.replayBuffer.record({
      turnSeq: 1,
      inputFingerprint: 'fp-single',
      path: 'open-local',
      firstProposal: { candidateKey: 'terminal_exec', raw: 'terminal_exec', path: 'open-local', adapterActive: false, latencyMs: 1 },
      hostHandling: 'pass',
      dispatchedCandidateKey: 'terminal_exec',
      receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'process_finished_without_business_proof', text: 'ok' },
      origin: 'local_first_pass',
      preferenceRevision: 0,
      recordedAt: new Date().toISOString(),
      sftSample: {
        messages: [{ role: 'user', content: 'only 1 trajectory so far' }],
        completion: '<tool_call>\n{"name":"terminal_exec","arguments":{"call_summary":"List","call_icon":["terminal"],"command":"Get-ChildItem"}}\n</tool_call>',
      },
    }, 'win-gate')

    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    const getStatus = defineInvoke(pair.rendererContext, electronDualPathGetStatus)

    const status = await getStatus()
    expect(status.diverseSftTrajectoryCount).toBe(1)
    expect(status.minDiverseTrajectories).toBe(5)

    const res = await runContinual({ replayRatio: 0.5 })
    expect(res.ok).toBe(false)
    expect(res.gatePassed).toBe(false)
    expect(res.diverseSftTrajectoryCount).toBe(1)
    expect(res.minDiverseTrajectories).toBe(5)
    expect(res.reasons).toEqual(['insufficient_diverse_trajectories:1<5'])
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it('allows continual LoRA promotion at 5 distinct trajectories and keeps wider 6-tool schema', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    let capturedBody: Record<string, unknown> | undefined
    const spawnFn = vi.fn(() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const emitter = new EventEmitter()
      let exitCode: number | null = null
      const proc: SpawnedProcessLike = {
        pid: 3335,
        stdout,
        stderr,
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
      }
      queueMicrotask(() => {
        stdout.write(`${JSON.stringify({
          ready: true,
          host: '127.0.0.1',
          port: 55401,
          gpu: 'RTX 4070 Ti',
          allParamsOnCuda: true,
          vramFreeMb: 9000,
          hooksActive: 0,
        })}\n`)
      })
      return proc
    })
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/continual/update')) {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-five-traj'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 10000,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const sixTools = ['terminal_exec', 'computer_observe', 'computer_act', 'computer_verify', 'dual_path_delegate', 'dual_path_read_evidence']
      .map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))
    const threeTools = ['terminal_exec', 'dual_path_delegate', 'dual_path_read_evidence']
      .map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }))

    const prompts = [
      'Patrol 1: observe the window without a screenshot and list files',
      'Patrol 2: observe the foreground app without a screenshot and check the working path',
      'Patrol 3: observe the desktop window without a screenshot and check git status',
      'Patrol 4: glance at the foreground window and list entry names',
      'Patrol 5: look at the top-level window and check package.json',
    ]
    prompts.forEach((userMsg, idx) => {
      runtime.replayBuffer.record({
        turnSeq: idx * 2 + 1,
        inputFingerprint: `fp-obs-${idx}`,
        path: 'open-local',
        firstProposal: { candidateKey: 'computer_observe', raw: 'computer_observe', path: 'open-local', adapterActive: false, latencyMs: 1 },
        hostHandling: 'pass',
        dispatchedCandidateKey: 'computer_observe',
        receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'observation_only', text: 'obs' },
        origin: 'local_first_pass',
        preferenceRevision: 0,
        recordedAt: new Date().toISOString(),
        sftSample: {
          messages: [{ role: 'user', content: userMsg }],
          tools: sixTools,
          completion: '<tool_call>\n{"name":"computer_observe","arguments":{"call_summary":"Observe","call_icon":["eye"],"includeScreenshot":false}}\n</tool_call>',
        },
      }, 'win-five')
      runtime.replayBuffer.record({
        turnSeq: idx * 2 + 2,
        inputFingerprint: `fp-term-${idx}`,
        path: 'open-local',
        firstProposal: { candidateKey: 'terminal_exec', raw: 'terminal_exec', path: 'open-local', adapterActive: false, latencyMs: 1 },
        hostHandling: 'pass',
        dispatchedCandidateKey: 'terminal_exec',
        receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'process_finished_without_business_proof', text: 'term' },
        origin: 'local_first_pass',
        preferenceRevision: 0,
        recordedAt: new Date().toISOString(),
        sftSample: {
          messages: [{ role: 'user', content: userMsg }],
          tools: threeTools,
          terminalToolResult: JSON.stringify({
            dispatchOutcome: 'response_received',
            content: [{ type: 'text', text: `notes-${idx}.md api_key=sk-secret999999999999` }],
            structuredContent: { hostReceipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'process_finished_without_business_proof' } },
          }),
          completion: '<tool_call>\n{"name":"terminal_exec","arguments":{"call_summary":"List","call_icon":["terminal"],"command":"Get-ChildItem"}}\n</tool_call>',
        },
      }, 'win-five')
    })

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'pytorch-bf16',
        pythonExe: 'mock-python',
        modelPath: 'mock-model',
        serverScript: 'mock-server.py',
      },
    })

    const res = await runContinual({ replayRatio: 0.5 })
    expect(res.ok).toBe(true)
    expect(res.gatePassed).toBe(true)
    expect(res.diverseSftTrajectoryCount).toBe(5)
    expect(res.minDiverseTrajectories).toBe(5)
    const sftItems = ((capturedBody?.trainSamples ?? []) as Array<Record<string, unknown>>).filter(s => Array.isArray(s.messages))
    // 5 trajectories * (1 beat1 + 3 beat2 + 1 beat3 stop) = 25 samples (20 tool_call, 5 stop summary).
    expect(sftItems).toHaveLength(25)
    const toolCallCount = sftItems.filter(item => String(item.completion).includes('<tool_call>')).length
    const stopSummaryCount = sftItems.filter(item => !String(item.completion).includes('<tool_call>')).length
    expect(toolCallCount).toBe(20)
    expect(stopSummaryCount).toBe(5)
    for (const item of sftItems) {
      expect(item.tools).toHaveLength(6)
      expect(String(item.completion)).not.toContain('sk-secret999999999999')
    }
    const stopItem = sftItems.find(item => !String(item.completion).includes('<tool_call>'))!
    const stopToolMsgs = (stopItem.messages as Array<{ role: string, content: string }>).filter(m => m.role === 'tool')
    expect(stopToolMsgs).toHaveLength(2)
    expect(stopToolMsgs[1].content).toContain('notes-')
    expect(String(stopItem.completion)).toContain('no further tool calls are needed')
  })

  it('parses markdown-fenced JSON delegation advice returned by real online LLMs', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: '```json\n{"adviceText":"Call computer_observe with includeScreenshot=false first.","candidateKey":"observe"}\n```',
        },
      }],
    }), { status: 200 })) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-fenced-json'),
      fetchImpl,
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const delegateOnce = defineInvoke(pair.rendererContext, electronDualPathDelegateOnce)
    await saveConfig({
      activePath: 'open-local',
      closedApi: {
        baseUrl: 'https://api.example.com/v1beta/openai',
        apiKey: 'sk-dummy-test-key',
        model: 'gemini-2.5-flash',
      },
      features: { externalDelegationEnabled: true },
    })

    const res = await delegateOnce({
      scope: 'env_inspect',
      allowExternalEgress: true,
      systemPrompt: 'Inspect safely',
      userPrompt: 'Check foreground window without screenshot',
    })
    expect(res.ok).toBe(true)
    expect(res.accepted).toBe(true)
    expect(res.candidateKey).toBe('observe')
    expect((res.advice as { adviceText?: string })?.adviceText).toBe('Call computer_observe with includeScreenshot=false first.')
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.com/v1beta/openai/chat/completions',
      expect.anything(),
    )
  })

  it('falls back to AIRI Consciousness when closedApi.apiKey is empty, and lets explicit apiKey override', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"adviceText":"From explicit closed-api.","candidateKey":"observe"}' } }],
    }), { status: 200 })) as unknown as typeof fetch
    const consultConsciousness = vi.fn(async (_payload: { systemPrompt: string, userPrompt: string, maxTokens?: number }) => ({
      text: '```json\n{"adviceText":"From AIRI Consciousness.","candidateKey":"observe"}\n```',
      providerId: 'google-generative-ai',
      model: 'gemini-2.5-flash',
    }))

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-consciousness-fallback'),
      fetchImpl,
      consultConsciousness,
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const delegateOnce = defineInvoke(pair.rendererContext, electronDualPathDelegateOnce)
    await saveConfig({
      activePath: 'open-local',
      closedApi: { baseUrl: '', apiKey: '', model: '' },
      features: { externalDelegationEnabled: true },
    })

    const resConsciousness = await delegateOnce({
      scope: 'env_inspect',
      allowExternalEgress: true,
      systemPrompt: 'Inspect safely',
      userPrompt: 'Check F:\\private\\vault api_key=sk-secret-123456',
    })
    expect(resConsciousness.ok).toBe(true)
    expect(resConsciousness.accepted).toBe(true)
    expect(resConsciousness.source).toBe('airi-consciousness')
    expect(resConsciousness.providerId).toBe('google-generative-ai')
    expect(resConsciousness.model).toBe('gemini-2.5-flash')
    expect(resConsciousness.candidateKey).toBe('observe')
    expect((resConsciousness.advice as { adviceText?: string })?.adviceText).toBe('From AIRI Consciousness.')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(consultConsciousness).toHaveBeenCalledTimes(1)
    const sentPacket = consultConsciousness.mock.calls[0]?.[0]?.userPrompt ?? ''
    expect(sentPacket).not.toContain('sk-secret-123456')
    expect(sentPacket).not.toContain('F:\\\\private\\\\vault')

    // Explicit closedApi.apiKey overrides Consciousness fallback.
    await saveConfig({
      closedApi: {
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-override-key',
        model: 'gpt-4o-mini',
      },
    })
    const resOverride = await delegateOnce({
      scope: 'env_inspect',
      allowExternalEgress: true,
      systemPrompt: 'Inspect safely',
      userPrompt: 'Check foreground window',
    })
    expect(resOverride.ok).toBe(true)
    expect(resOverride.source).toBe('closed-api')
    expect(resOverride.providerId).toBe('closed-api')
    expect(resOverride.model).toBe('gpt-4o-mini')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(consultConsciousness).toHaveBeenCalledTimes(1)
  })

  it('prevents llama-server from waking mid-training and guarantees --lora reload after training completes', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const llamaSpawnArgs: string[][] = []
    let releaseUpdate!: () => void
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdate = resolve
    })
    let onUpdateStarted!: () => void
    const updateStarted = new Promise<void>((resolve) => {
      onUpdateStarted = resolve
    })

    const spawnFn = vi.fn((cmd: string, args: string[]) => {
      const isLlama = cmd.includes('llama-server')
      if (isLlama)
        llamaSpawnArgs.push(args)
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const emitter = new EventEmitter()
      let exitCode: number | null = null
      const proc: SpawnedProcessLike = {
        pid: isLlama ? 4401 : 4402,
        stdout,
        stderr,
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
      }
      if (!isLlama) {
        queueMicrotask(() => {
          stdout.write(`${JSON.stringify({
            ready: true,
            host: '127.0.0.1',
            port: 55410,
            gpu: 'RTX 4070 Ti',
            allParamsOnCuda: true,
            vramFreeMb: 9000,
            hooksActive: 0,
          })}\n`)
        })
      }
      return proc
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
      if (url.endsWith('/v1/continual/update')) {
        onUpdateStarted()
        await updateGate
        return new Response(JSON.stringify({
          ok: true,
          gatePassed: true,
          reasons: [],
          ggufLoraPath: 'promoted-continual.gguf',
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-training-guard'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 9000,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const startServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const ensureEndpoint = defineInvoke(pair.rendererContext, electronDualPathEnsureLocalChatEndpoint)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)

    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'mock-model.gguf',
        pythonExe: 'mock-python',
        modelPath: 'mock-bf16-model',
        serverScript: 'mock-server.py',
      },
      features: { useLocalMainChatBrain: true },
    })

    await startServer()
    expect(llamaSpawnArgs).toHaveLength(1)

    const trainingPromise = runContinual({ replayRatio: 0.5 })
    await updateStarted

    // While PyTorch training is active, chat must NOT wake llama-server!
    const midEndpoint = await ensureEndpoint()
    expect(midEndpoint.enabled).toBe(false)
    expect(midEndpoint.error).toContain('training is in progress')
    expect(llamaSpawnArgs).toHaveLength(1)

    releaseUpdate()
    const res = await trainingPromise
    expect(res.ok).toBe(true)
    expect(res.gatePassed).toBe(true)
    expect(res.ggufLoraAttached).toBe(true)
    expect(llamaSpawnArgs).toHaveLength(2)
    expect(llamaSpawnArgs[1]).toContain('--lora')
    expect(llamaSpawnArgs[1]).toContain('promoted-continual.gguf')
  })

  it('uses node:http for continual updates when fetchImpl is default and enforces continualTimeoutMs', async () => {
    let shouldDelay = false
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/continual/update') {
        const send = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            ok: true,
            gatePassed: true,
            ggufLoraPath: 'C:\\mock\\continual_lora.gguf',
            replayRatio: 0.5,
          }))
        }
        if (shouldDelay) {
          setTimeout(send, 350)
          return
        }
        req.resume()
        req.on('end', send)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => {
      server.close()
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const gpu = new ManagedGpuInferenceProcess({
      continualTimeoutMs: 120,
      spawnFn: () => {
        const child = new MockChildProcess()
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port, gpu: 'mock', allParamsOnCuda: true })}\n`)
        })
        return child
      },
    })
    cleanups.push(() => {
      void gpu.stop()
    })

    await gpu.start({
      inferenceBackend: 'pytorch-bf16',
      hardwareMode: 'consumer-auto',
      llamaServerBin: '',
      ggufModelPath: '',
      ggufLoraPath: '',
      idleSleepMinutes: 5,
      pythonExe: 'mock-python',
      serverScript: 'mock-server.py',
      modelPath: 'mock-model',
      modelProfileId: DEFAULT_MODEL_PROFILE_ID,
      adapterPath: '',
      adapterProfile: '',
      prefAdapterPath: '',
      prefManifestPath: '',
      minFreeVramMb: DEFAULT_MIN_FREE_VRAM_MB,
    })

    const okRes = await gpu.runContinualUpdate({ replayRatio: 0.5 })
    expect(okRes).toMatchObject({
      ok: true,
      gatePassed: true,
      ggufLoraPath: 'C:\\mock\\continual_lora.gguf',
      replayRatio: 0.5,
    })

    shouldDelay = true
    const timeoutRes = await gpu.runContinualUpdate({ replayRatio: 0.5 })
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.error).toMatch(/timed out after 120ms/i)
  })

  it('does not emit a synthetic stop beat for an observe-only trajectory', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    let capturedBody: Record<string, unknown> | undefined
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v1/continual/update')) {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const spawnFn = vi.fn(() => {
      const child = new MockChildProcess()
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55411, gpu: 'RTX 4070 Ti', allParamsOnCuda: true, vramFreeMb: 9000, hooksActive: 0 })}\n`)
      })
      return child
    })

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-obs-only'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 10000,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    runtime.replayBuffer.record({
      turnSeq: 1,
      inputFingerprint: 'fp-obs-only',
      path: 'open-local',
      firstProposal: { candidateKey: 'computer_observe', raw: 'computer_observe', path: 'open-local', adapterActive: false, latencyMs: 1 },
      hostHandling: 'pass',
      dispatchedCandidateKey: 'computer_observe',
      receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'observation_only', text: 'obs' },
      origin: 'local_first_pass',
      preferenceRevision: 0,
      recordedAt: new Date().toISOString(),
      sftSample: {
        messages: [{ role: 'user', content: 'Observe the window first, then check files (terminal step not completed)' }],
        observeToolResult: JSON.stringify({ content: [{ type: 'text', text: '[Desktop Observe] Explorer.exe' }] }),
        completion: '<tool_call>\n{"name":"computer_observe","arguments":{"call_summary":"Observe","call_icon":["eye"],"includeScreenshot":false}}\n</tool_call>',
      },
    }, 'win-obs-only')

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'pytorch-bf16',
        pythonExe: 'mock-python',
        modelPath: 'mock-model',
        serverScript: 'mock-server.py',
      },
    })

    const res = await runContinual({ replayRatio: 0.5, minDiverseTrajectories: 1 })
    expect(res.ok).toBe(true)
    const sftItems = ((capturedBody?.trainSamples ?? []) as Array<Record<string, unknown>>).filter(s => Array.isArray(s.messages))
    expect(sftItems).toHaveLength(1)
    expect(String(sftItems[0].completion)).toContain('computer_observe')
    expect(String(sftItems[0].completion)).not.toContain('no further tool calls are needed')
  })

  it('blocks training before spawning PyTorch when post-sleep free VRAM < 8500 MiB and restores llama-server', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let llamaSpawnCount = 0
    let pySpawnCount = 0
    const spawnFn = vi.fn((cmd: string, args: string[]) => {
      const child = new MockChildProcess()
      if (cmd.includes('llama-server')) {
        llamaSpawnCount += 1
        const portIdx = args.indexOf('--port')
        const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 55420
        queueMicrotask(() => {
          child.stderr.write(`server is listening on http://127.0.0.1:${port}\n`)
        })
      }
      else {
        pySpawnCount += 1
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55421, gpu: 'RTX 4070 Ti', allParamsOnCuda: true, vramFreeMb: 9000, hooksActive: 0 })}\n`)
        })
      }
      return child
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ status: 'ok', ok: true, hooksActive: 0 }), { status: 200 })
      return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-vram-guard-block'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 7258,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const startServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)

    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'mock-model.gguf',
        pythonExe: 'mock-python',
        modelPath: 'mock-bf16-model',
        serverScript: 'mock-server.py',
      },
    })

    await startServer()
    expect(llamaSpawnCount).toBe(1)

    const res = await runContinual({ replayRatio: 0.5 })
    expect(res.ok).toBe(false)
    expect(res.gatePassed).toBe(false)
    expect(res.reasons).toEqual(['insufficient_training_vram:7258<8500'])
    expect(res.vramFreeMb).toBe(7258)
    expect(res.minTrainingFreeVramMb).toBe(8500)
    expect(res.error).toContain('7258 / 8500 MiB')
    expect(pySpawnCount).toBe(0)
    expect(llamaSpawnCount).toBe(2)
  })

  it('allows training when post-sleep free VRAM >= 8500 MiB', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    let pySpawnCount = 0
    const spawnFn = vi.fn((cmd: string, args: string[]) => {
      const child = new MockChildProcess()
      if (cmd.includes('llama-server')) {
        const portIdx = args.indexOf('--port')
        const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 55430
        queueMicrotask(() => {
          child.stderr.write(`server is listening on http://127.0.0.1:${port}\n`)
        })
      }
      else {
        pySpawnCount += 1
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55431, gpu: 'RTX 4070 Ti', allParamsOnCuda: true, vramFreeMb: 9200, hooksActive: 0 })}\n`)
        })
      }
      return child
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ status: 'ok', ok: true, hooksActive: 0 }), { status: 200 })
      if (url.endsWith('/v1/continual/update'))
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-vram-guard-allow'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 9200,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const startServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)

    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'mock-model.gguf',
        pythonExe: 'mock-python',
        modelPath: 'mock-bf16-model',
        serverScript: 'mock-server.py',
      },
    })

    await startServer()
    const res = await runContinual({ replayRatio: 0.5 })
    expect(res.ok).toBe(true)
    expect(res.gatePassed).toBe(true)
    expect(pySpawnCount).toBe(1)
  })

  it('computes dynamic training VRAM thresholds across model sizes, CSV columns, and safetensors dirs', () => {
    expect(parseNvidiaSmiCsv('NVIDIA GeForce RTX 4070 Ti, 12282, 9854')).toEqual({
      gpuName: 'NVIDIA GeForce RTX 4070 Ti',
      vramTotalMb: 12282,
      vramFreeMb: 9854,
    })
    expect(parseNvidiaSmiCsv('NVIDIA GeForce RTX 4070 Ti, 12282, 9854, 37')).toEqual({
      gpuName: 'NVIDIA GeForce RTX 4070 Ti',
      vramTotalMb: 12282,
      vramFreeMb: 9854,
      gpuUtilizationPct: 37,
    })
    expect(parseNvidiaSmiCsv('NVIDIA GeForce RTX 4070 Ti, 12282, 9854, [N/A]')).toEqual({
      gpuName: 'NVIDIA GeForce RTX 4070 Ti',
      vramTotalMb: 12282,
      vramFreeMb: 9854,
    })

    // 1.5B (~2950 MiB) fits 8 GB GPU; 3B (5886 MiB) requires ~8386 MiB; 7B (14500 MiB) exceeds 12 GB GPU.
    expect(computeDynamicTrainingFreeVramMb({ modelWeightsMb: 2950 })).toBe(5450)
    expect(computeDynamicTrainingFreeVramMb({ modelWeightsMb: 5886 })).toBe(8386)
    expect(computeDynamicTrainingFreeVramMb({ modelWeightsMb: 14500 })).toBe(19260)

    const modelDir = join(tempDir, 'mock-weights')
    mkdirSync(modelDir, { recursive: true })
    writeFileSync(join(modelDir, 'model-00001.safetensors'), Buffer.alloc(4 * 1024 * 1024))
    writeFileSync(join(modelDir, 'model-00002.safetensors'), Buffer.alloc(2 * 1024 * 1024))
    writeFileSync(join(modelDir, 'adapter_model.safetensors'), Buffer.alloc(5 * 1024 * 1024))
    expect(estimateModelWeightsMb(modelDir)).toBe(6)

    const readiness7b = evaluateTrainingReadiness({
      tier: {
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 10000,
        gpuUtilizationPct: 5,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      },
      minFreeVramOverrideMb: 19260,
    })
    expect(readiness7b.canTrainNow).toBe(false)
    expect(readiness7b.blockReason).toBe('insufficient_total_vram')
  })

  it('allows a smaller model below 8500 MiB free VRAM, exposes trainingReadiness in status, and blocks when GPU compute is busy', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    const smallModelDir = join(tempDir, 'small-model')
    mkdirSync(smallModelDir, { recursive: true })
    writeFileSync(join(smallModelDir, 'model.safetensors'), Buffer.alloc(100 * 1024 * 1024))

    let pySpawnCount = 0
    let llamaSpawnCount = 0
    let mockGpuUtil = 10
    const spawnFn = vi.fn((cmd: string, args: string[]) => {
      const child = new MockChildProcess()
      if (cmd.includes('llama-server')) {
        llamaSpawnCount += 1
        const portIdx = args.indexOf('--port')
        const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 55440
        queueMicrotask(() => {
          child.stderr.write(`server is listening on http://127.0.0.1:${port}\n`)
        })
      }
      else {
        pySpawnCount += 1
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55441, gpu: 'RTX 4090', allParamsOnCuda: true, vramFreeMb: 15000, hooksActive: 0 })}\n`)
        })
      }
      return child
    })

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ status: 'ok', ok: true, hooksActive: 0 }), { status: 200 })
      if (url.endsWith('/v1/continual/update'))
        return new Response(JSON.stringify({ ok: true, gatePassed: true, reasons: [] }), { status: 200 })
      return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-dynamic-gate'),
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 24576,
        vramFreeMb: mockGpuUtil >= 60 ? 15000 : 5000,
        gpuUtilizationPct: mockGpuUtil,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const getStatus = defineInvoke(pair.rendererContext, electronDualPathGetStatus)
    const startServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)

    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'mock-model.gguf',
        pythonExe: 'mock-python',
        modelPath: smallModelDir,
        serverScript: 'mock-server.py',
      },
    })

    // 100 MiB weights -> required = 100 + 1800 + 700 = 2600 MiB; 5000 MiB free passes even though < 8500!
    const status = await getStatus()
    expect(status.trainingReadiness).toMatchObject({
      modelWeightsMb: 100,
      requiredFreeVramMb: 2600,
      canTrainNow: true,
    })

    await startServer()
    const passRes = await runContinual({ replayRatio: 0.5 })
    expect(passRes.ok).toBe(true)
    expect(passRes.gatePassed).toBe(true)
    expect(pySpawnCount).toBe(1)

    // Even with 15,000 MiB free VRAM on a 24 GB card, 88% GPU compute load blocks training and restores llama-server.
    mockGpuUtil = 88
    const busyRes = await runContinual({ replayRatio: 0.5 })
    expect(busyRes.ok).toBe(false)
    expect(busyRes.gatePassed).toBe(false)
    expect(busyRes.reasons).toEqual(['gpu_busy_before_training:88>=60'])
    expect(busyRes.gpuUtilizationPct).toBe(88)
    expect(pySpawnCount).toBe(1)
    expect(llamaSpawnCount).toBe(3)
  })

  it('serves weekly autonomy curve and compiles/enables persona control vector alongside GGUF LoRA', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const storeRoot = join(tempDir, 'dual-path-step3a')
    const llamaArgsSeen: string[][] = []
    const spawnFn = vi.fn((cmd: string, args: string[], _opts: SpawnOptions): SpawnedProcessLike => {
      const stderr = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        pid: 7777,
        stdout: new PassThrough(),
        stderr,
        exitCode: null as number | null,
        kill: vi.fn(() => {
          child.exitCode = 0
          setImmediate(() => child.emit('exit', 0, null))
          return true
        }),
      })
      if (cmd.includes('llama')) {
        llamaArgsSeen.push([...args])
        const portIdx = args.indexOf('--port')
        const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 55450
        queueMicrotask(() => {
          stderr.write(`server is listening on http://127.0.0.1:${port}\n`)
        })
      }
      return child
    })
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })) as unknown as typeof fetch

    let mockCos = 1e-7
    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot,
      verifySender: () => {},
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 9200,
        gpuUtilizationPct: 5,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
      compilePersonaVector: async ({ outGguf }) => ({
        ok: true,
        ggufPath: outGguf,
        metaPath: outGguf.replace(/\.gguf$/, '.meta.json'),
        modelHint: 'qwen2',
        recommendedScale: 0.42,
        recommendedLayerRange: [12, 30],
        maxAbsCosAfter: mockCos,
        compileSeconds: 3.1,
        peakVramMb: 6400,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    runtime.autonomyTelemetry.record({
      episodeId: 'ep-curve-1',
      weekId: '2026-W52',
      recordedAt: '2026-12-23T10:00:00.000Z',
      sessionId: 's1',
      outcome: 'delegated_to_a',
      modelId: 'qwen2.5-3b-l4-t4-q4_k_m.gguf',
      backend: 'llama-gguf',
      adapterId: 'base',
      personaVectorActive: false,
      toolCallCount: 2,
      delegationCount: 1,
      correctionCount: 0,
      verified: true,
      toolsUsed: ['computer_observe'],
    })
    runtime.autonomyTelemetry.record({
      episodeId: 'ep-curve-2',
      weekId: '2026-W53',
      recordedAt: '2026-12-30T10:00:00.000Z',
      sessionId: 's2',
      outcome: 'independent_local',
      modelId: 'qwen2.5-3b-l4-t4-q4_k_m.gguf',
      backend: 'llama-gguf',
      adapterId: 'w1-lora.gguf',
      personaVectorActive: true,
      personaVectorScale: 0.42,
      toolCallCount: 2,
      delegationCount: 0,
      correctionCount: 0,
      verified: true,
      toolsUsed: ['computer_observe', 'terminal_exec'],
    })

    const getCurve = defineInvoke(pair.rendererContext, electronDualPathGetAutonomyCurve)
    const curve = await getCurve()
    expect(curve.totalEpisodes).toBe(2)
    expect(curve.points.map(p => p.weekId)).toEqual(['2026-W52', '2026-W53'])
    expect(curve.points[1].independentAutonomyRate).toBe(1)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const startServer = defineInvoke(pair.rendererContext, electronDualPathStartGpuServer)
    const compilePersona = defineInvoke(pair.rendererContext, electronDualPathCompilePersonaVector)

    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'mock-model.gguf',
        ggufLoraPath: join(storeRoot, 'w1-lora.gguf'),
        modelPath: join(storeRoot, 'mock-hf-model'),
      },
    })
    await startServer()

    const okRes = await compilePersona(undefined)
    expect(okRes.ok).toBe(true)
    expect(okRes.recommendedScale).toBe(0.42)
    expect(okRes.attachedAndRestarted).toBe(true)
    // Restarted llama-server must co-load BOTH --lora and --control-vector-scaled simultaneously!
    const lastLlamaArgs = llamaArgsSeen[llamaArgsSeen.length - 1]
    expect(lastLlamaArgs).toContain('--lora')
    expect(lastLlamaArgs).toContain('--control-vector-scaled')

    // Orthogonality gate failure must refuse without overwriting config.
    mockCos = 0.01
    const failRes = await compilePersona(undefined)
    expect(failRes.ok).toBe(false)
    expect(failRes.reasons?.[0]).toContain('orthogonality_gate_failed')
  })

  it('uses cross-week stratified SFT replay (no slice(-24)), disjoint anchors/probes, and disk LoRA warm-start', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)
    const storeRoot = join(tempDir, 'dual-path-stratified')
    const capturedBodies: Array<Record<string, unknown>> = []
    const prevDeltaPath = join(storeRoot, 'prev-delta.safetensors')
    mkdirSync(storeRoot, { recursive: true })
    writeFileSync(prevDeltaPath, 'mock-safetensors', 'utf8')

    const spawnFn = vi.fn((_cmd: string, _args: string[], _opts: SpawnOptions) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 8888,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null,
        kill: vi.fn(() => {
          child.exitCode = 0
          setImmediate(() => child.emit('exit', 0, null))
          return true
        }),
      })
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ ready: true, host: '127.0.0.1', port: 55480, gpu: 'RTX 4070 Ti', allParamsOnCuda: true, vramFreeMb: 9500, hooksActive: 0 })}\n`)
      })
      return child
    })
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/health'))
        return new Response(JSON.stringify({ ok: true, hooksActive: 0 }), { status: 200 })
      if (url.endsWith('/v1/continual/update')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        capturedBodies.push(body)
        return new Response(JSON.stringify({
          ok: true,
          gatePassed: true,
          deltaPath: join(storeRoot, 'next-delta.safetensors'),
          ggufLoraPath: join(storeRoot, 'next-lora.gguf'),
          reasons: [],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot,
      verifySender: () => {},
      spawnFn,
      fetchImpl,
      probeHardware: async () => ({
        tier: 'high',
        vramTotalMb: 12282,
        vramFreeMb: 9500,
        gpuUtilizationPct: 5,
        wddmReserveMb: 1536,
        recommendedBackend: 'llama-gguf',
        recommendedGpuLayers: 99,
        recommendedCtxSize: 8192,
        recommendedKvCache: 'q8_0',
        recommendedIdleSleepMinutes: 5,
      }),
    })
    cleanups.push(runtime.disposeQuitHook)

    // Seed 3 Week-1 trajectories + 30 newer Week-2 trajectories (> 24!) to prove Week 1 is NOT dropped by .slice(-24).
    for (let i = 0; i < 3; i++) {
      runtime.replayBuffer.record({
        turnSeq: i + 1,
        weekId: '2026-W50',
        attemptId: `w1-${i}#a1`,
        inputFingerprint: `fp-w1-${i}`,
        path: 'open-local',
        firstProposal: { path: 'open-local', candidateKey: 'terminal_exec', raw: 'terminal_exec', adapterActive: false, latencyMs: 1 },
        hostHandling: 'pass',
        receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'process_finished_without_business_proof', text: 'ok' },
        sftSample: {
          messages: [{ role: 'user', content: `week1 task ${i}` }],
          completion: `<tool_call>\n{"name":"terminal_exec","arguments":{"command":"echo w1-${i}"}}\n</tool_call>`,
          stratum: 'tool_verified',
        },
        recordedAt: '2026-12-09T00:00:00.000Z',
      }, '2026-W50')
    }
    for (let i = 0; i < 30; i++) {
      runtime.replayBuffer.record({
        turnSeq: 100 + i,
        weekId: '2026-W53',
        attemptId: `w2-${i}#a1`,
        inputFingerprint: `fp-w2-${i}`,
        path: 'open-local',
        firstProposal: { path: 'open-local', candidateKey: 'terminal_exec', raw: 'terminal_exec', adapterActive: false, latencyMs: 1 },
        hostHandling: 'pass',
        receipt: { dispatch: 'sent', outcome: 'unknown', reasonCode: 'process_finished_without_business_proof', text: 'ok' },
        sftSample: {
          messages: [{ role: 'user', content: `week2 task ${i}` }],
          completion: `<tool_call>\n{"name":"terminal_exec","arguments":{"command":"echo w2-${i}"}}\n</tool_call>`,
          stratum: 'tool_verified',
        },
        recordedAt: '2026-12-30T00:00:00.000Z',
      }, '2026-W53')
    }

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        pythonExe: 'mock-python',
        modelPath: 'mock-model',
        serverScript: 'mock-server.py',
        continualAdapterPath: prevDeltaPath,
      },
    })

    const res = await runContinual({ replayRatio: 0.5 })
    expect(res.ok).toBe(true)
    expect(res.priorWeekCounts?.['2026-W50']).toBe(3)
    expect(res.replayRatio).toBeGreaterThanOrEqual(0.5)

    // Ephemeral restart warm-start: initAdapterPath passed to Python and next deltaPath persisted!
    expect(capturedBodies[0].initAdapterPath).toBe(prevDeltaPath)
    expect(loadDualPathConfig(tempDir).openLocal.continualAdapterPath).toBe(join(storeRoot, 'next-delta.safetensors'))

    // Training anchors vs promotion gate probes must have strictly ZERO prompt overlap!
    const trainPrompts = new Set(
      (capturedBodies[0].trainSamples as Array<Record<string, unknown>>)
        .map(s => String(s.userPrompt ?? '').trim())
        .filter(Boolean),
    )
    const evalPrompts = (capturedBodies[0].evalSamples as Array<Record<string, unknown>>)
      .map(s => String(s.userPrompt ?? '').trim())
      .filter(Boolean)
    expect(evalPrompts.length).toBeGreaterThanOrEqual(4)
    for (const p of evalPrompts)
      expect(trainPrompts.has(p)).toBe(false)
  })

  it('blocks continual update on base_model_mismatch (9B GGUF vs 3B HF) and estimates 4-bit QLoRA VRAM for 9B on 12 GB GPU', async () => {
    const pair = createElectronEventaPair()
    cleanups.push(pair.dispose)

    // Verify 4-bit NF4 QLoRA dynamic VRAM estimation allows 18.4 GB 9B weights on 12 GB GPU (~8.1 GB < 12.2 GB).
    const qloraReqMb = computeDynamicTrainingFreeVramMb({ modelWeightsMb: 18_400, vramTotalMb: 12_282 })
    expect(qloraReqMb).toBeGreaterThanOrEqual(7_000)
    expect(qloraReqMb).toBeLessThan(10_500)

    const spawnFn = vi.fn()
    const runtime = setupDualPathRuntime(pair.mainContext, {
      userDataDir: tempDir,
      storeRoot: join(tempDir, 'dual-path-mismatch'),
      verifySender: () => {},
      spawnFn,
    })
    cleanups.push(runtime.disposeQuitHook)

    const saveConfig = defineInvoke(pair.rendererContext, electronDualPathSaveConfig)
    const runContinual = defineInvoke(pair.rendererContext, electronDualPathRunContinualUpdate)
    await saveConfig({
      activePath: 'open-local',
      openLocal: {
        inferenceBackend: 'llama-gguf',
        llamaServerBin: 'mock-llama-server',
        ggufModelPath: 'F:/models/Qwen3.5-9B-Q4_K_M.gguf',
        pythonExe: 'mock-python',
        modelPath: 'F:/models/qwen2.5-3b-l4-merged',
        serverScript: 'mock-server.py',
      },
    })

    const res = await runContinual({ replayRatio: 0.5 })
    expect(res.ok).toBe(false)
    expect(res.gatePassed).toBe(false)
    expect(res.reasons?.some(r => r.startsWith('base_model_mismatch:'))).toBe(true)
    expect(spawnFn).not.toHaveBeenCalled()
  })
})
