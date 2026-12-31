import type {
  DualPathConfig,
  DualPathConfigUpdatePayload,
  DualPathConfigView,
  DualPathHardwareMode,
  DualPathInferenceBackend,
  DualPathKind,
} from '../../../../shared/eventa/dual-path'

import process from 'node:process'

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DUAL_PATH_CONFIG_FILENAME = 'dual-path-config.json'

export const DEFAULT_MIN_FREE_VRAM_MB = 6800
export const DEFAULT_MIN_TRAINING_FREE_VRAM_MB = 8500
export const DEFAULT_REPLAY_RATIO = 0.5
export const DEFAULT_AUTO_TRIGGER_THRESHOLD = 20
export const DEFAULT_MIN_DIVERSE_TRAJECTORIES = 5
export const DEFAULT_OPEN_LOCAL_MODEL_PATH = ''
export const DEFAULT_MODEL_PROFILE_ID = 'qwen2.5-3b-l4-merged'
export const DEFAULT_IDLE_SLEEP_MINUTES = 3

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function defaultServerScript() {
  const script = join('services', 'open-model-inference', 'server.py')
  // A packaged build may supply the Python service as an unpacked resource.
  if (process.resourcesPath) {
    const packaged = join(process.resourcesPath, script)
    if (existsSync(packaged))
      return packaged
  }
  // Start at this module, never at the caller's working directory.
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    const candidate = join(dir, script)
    if (existsSync(join(dir, 'pnpm-workspace.yaml')) && existsSync(candidate))
      return candidate
  }
  return ''
}

export function resolveDefaultPersonaCompilerScript(): string {
  const envPath = process.env.AIRI_PERSONA_COMPILER_SCRIPT?.trim()
  if (envPath)
    return envPath

  const script = join('services', 'open-model-inference', 'compile_persona_vector.py')
  if (process.resourcesPath) {
    const packaged = join(process.resourcesPath, script)
    if (existsSync(packaged))
      return packaged
  }
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    const candidate = join(dir, script)
    if (existsSync(join(dir, 'pnpm-workspace.yaml')) && existsSync(candidate))
      return candidate
  }
  return ''
}

export function inferControlVectorModelHint(modelPath: string): string {
  const trimmed = modelPath.trim()
  if (!trimmed)
    return 'qwen2'
  const configPath = join(trimmed, 'config.json')
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
      if (isRecord(parsed) && typeof parsed.model_type === 'string') {
        const modelType = parsed.model_type.toLowerCase()
        if (modelType.startsWith('qwen3'))
          return 'qwen3'
        if (modelType.startsWith('qwen2'))
          return 'qwen2'
        if (modelType.startsWith('gemma2'))
          return 'gemma2'
        if (modelType.startsWith('gemma'))
          return 'gemma'
        if (modelType.startsWith('llama') || modelType.startsWith('mistral'))
          return 'llama'
        return modelType
      }
    }
    catch {
      // Fall back to path heuristic below.
    }
  }
  const lower = trimmed.toLowerCase()
  if (lower.includes('qwen3'))
    return 'qwen3'
  if (lower.includes('gemma2'))
    return 'gemma2'
  if (lower.includes('smollm') || lower.includes('llama') || lower.includes('mistral'))
    return 'llama'
  return 'qwen2'
}

export function resolveDefaultModelPath(): string {
  const envPath = process.env.AIRI_OPEN_LOCAL_MODEL_PATH?.trim()
  if (envPath)
    return envPath

  const relativeCandidates = [
    join('browser-draft-p0', 'p2', 'routing', 'l4_breakthrough', 'exported_l4_t4_model'),
    join('models', 'qwen2.5-3b-l4-merged'),
  ]
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    for (const rel of relativeCandidates) {
      const candidate = join(dir, rel)
      if (existsSync(candidate))
        return candidate
    }
  }
  return ''
}

export function resolveDefaultPythonExe(): string {
  const envPython = process.env.AIRI_OPEN_LOCAL_PYTHON?.trim()
  if (envPython)
    return envPython

  const relExe = process.platform === 'win32'
    ? join('Scripts', 'python.exe')
    : join('bin', 'python')

  const venvDir = process.env.VIRTUAL_ENV?.trim()
  if (venvDir) {
    const candidate = join(venvDir, relExe)
    if (existsSync(candidate))
      return candidate
  }

  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    const candidate = join(dir, '.venv', relExe)
    if (existsSync(candidate))
      return candidate
  }

  return 'python'
}

export function resolveDefaultPrefAdapter(): { prefAdapterPath: string, prefManifestPath: string } {
  const prefAdapterPath = process.env.AIRI_OPEN_LOCAL_PREF_ADAPTER_PATH?.trim() ?? ''
  const prefManifestPath = process.env.AIRI_OPEN_LOCAL_PREF_MANIFEST_PATH?.trim() ?? ''
  if (!prefAdapterPath || !prefManifestPath)
    return { prefAdapterPath: '', prefManifestPath: '' }
  if (!existsSync(prefAdapterPath) || !existsSync(prefManifestPath))
    return { prefAdapterPath: '', prefManifestPath: '' }

  try {
    const raw = JSON.parse(readFileSync(prefManifestPath, 'utf8')) as unknown
    if (
      isRecord(raw)
      && isRecord(raw.antiSycophancyVeto)
      && raw.antiSycophancyVeto.approved === true
    ) {
      return { prefAdapterPath, prefManifestPath }
    }
  }
  catch {
    return { prefAdapterPath: '', prefManifestPath: '' }
  }
  return { prefAdapterPath: '', prefManifestPath: '' }
}

export function resolveDefaultLlamaServerBin(): string {
  const envBin = process.env.AIRI_LLAMA_SERVER_BIN?.trim()
  if (envBin)
    return envBin

  const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  const relCandidates = [
    join('tools', 'llama.cpp', exeName),
    join('llama.cpp', exeName),
  ]
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    for (const rel of relCandidates) {
      const candidate = join(dir, rel)
      if (existsSync(candidate))
        return candidate
    }
  }
  return ''
}

export function resolveDefaultConvertLoraScript(llamaServerBin?: string): string {
  const envScript = process.env.AIRI_LLAMA_CONVERT_LORA_SCRIPT?.trim()
  if (envScript)
    return envScript

  const bin = llamaServerBin?.trim()
  if (bin) {
    const binDir = dirname(bin)
    const adjacent = [
      join(binDir, 'convert-repo', 'convert_lora_to_gguf.py'),
      join(binDir, 'convert_lora_to_gguf.py'),
    ]
    for (const candidate of adjacent) {
      if (existsSync(candidate))
        return candidate
    }
  }

  const relCandidates = [
    join('tools', 'llama.cpp', 'convert-repo', 'convert_lora_to_gguf.py'),
    join('tools', 'llama.cpp', 'convert_lora_to_gguf.py'),
  ]
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    for (const rel of relCandidates) {
      const candidate = join(dir, rel)
      if (existsSync(candidate))
        return candidate
    }
  }
  return ''
}

export function resolveDefaultGgufModelPath(): string {
  const envPath = process.env.AIRI_OPEN_LOCAL_GGUF_PATH?.trim()
  if (envPath)
    return envPath

  const relDirs = [
    join('tools', 'models-gguf'),
    'models',
  ]
  for (let dir = import.meta.dirname; dir && dirname(dir) !== dir; dir = dirname(dir)) {
    for (const rel of relDirs) {
      const candidateDir = join(dir, rel)
      if (!existsSync(candidateDir))
        continue
      try {
        const files = readdirSync(candidateDir)
          .filter(name => name.toLowerCase().endsWith('.gguf'))
          .sort()
        const preferred = files.find(name => name.toLowerCase().includes('qwen2.5') && name.toLowerCase().includes('q4_k_m'))
          ?? files.find(name => name.toLowerCase().includes('q4_k_m'))
          ?? files[0]
        if (preferred)
          return join(candidateDir, preferred)
      }
      catch {
        // Ignore unreadable directories during discovery.
      }
    }
  }
  return ''
}

function isInferenceBackend(value: unknown): value is DualPathInferenceBackend {
  return value === 'llama-gguf' || value === 'pytorch-bf16'
}

function isHardwareMode(value: unknown): value is DualPathHardwareMode {
  return value === 'consumer-auto' || value === 'strict-gpu'
}

function isKvCacheType(value: unknown): value is 'q8_0' | 'q4_0' | 'f16' {
  return value === 'q8_0' || value === 'q4_0' || value === 'f16'
}

function readNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return Math.floor(value)
  return fallback
}

function readOptionalNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return Math.floor(value)
  return undefined
}

function readOptionalPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1)
    return Math.floor(value)
  return undefined
}

function readOptionalControlVectorScale(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 4)
    return value
  return undefined
}

export function getDefaultDualPathConfig(): DualPathConfig {
  const pref = resolveDefaultPrefAdapter()
  const llamaServerBin = resolveDefaultLlamaServerBin()
  const ggufModelPath = resolveDefaultGgufModelPath()
  return {
    activePath: 'closed-api',
    closedApi: {
      baseUrl: 'https://api.openai.com',
      apiKey: '',
      model: 'gpt-4o-mini',
    },
    openLocal: {
      pythonExe: resolveDefaultPythonExe(),
      pythonPathExtra: process.env.AIRI_OPEN_LOCAL_PYTHONPATH?.trim() ?? '',
      serverScript: defaultServerScript(),
      modelPath: resolveDefaultModelPath(),
      adapterPath: '',
      adapterProfile: '',
      modelProfileId: DEFAULT_MODEL_PROFILE_ID,
      prefAdapterPath: pref.prefAdapterPath,
      prefManifestPath: pref.prefManifestPath,
      minFreeVramMb: DEFAULT_MIN_FREE_VRAM_MB,
      inferenceBackend: llamaServerBin && ggufModelPath ? 'llama-gguf' : 'pytorch-bf16',
      hardwareMode: 'consumer-auto',
      llamaServerBin,
      ggufModelPath,
      ggufLoraPath: '',
      continualAdapterPath: '',
      ggufControlVectorPath: '',
      idleSleepMinutes: DEFAULT_IDLE_SLEEP_MINUTES,
    },
    continual: {
      replayRatio: DEFAULT_REPLAY_RATIO,
      autoTriggerThreshold: DEFAULT_AUTO_TRIGGER_THRESHOLD,
      minDiverseTrajectories: DEFAULT_MIN_DIVERSE_TRAJECTORIES,
    },
    features: {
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
    },
  }
}

export function getDualPathConfigPath(userDataDir: string): string {
  return join(userDataDir, DUAL_PATH_CONFIG_FILENAME)
}

function isDualPathKind(value: unknown): value is DualPathKind {
  return value === 'closed-api' || value === 'open-local'
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function readPositiveInt(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return Math.floor(value)
  return fallback
}

function normalizeLoadedReplayRatio(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 1)
    return value
  return fallback
}

function normalizeConfig(raw: unknown): DualPathConfig {
  const defaults = getDefaultDualPathConfig()
  if (!isRecord(raw))
    return defaults

  const closedApi = isRecord(raw.closedApi) ? raw.closedApi : {}
  const openLocal = isRecord(raw.openLocal) ? raw.openLocal : {}
  const continual = isRecord(raw.continual) ? raw.continual : {}
  const features = isRecord(raw.features) ? raw.features : {}

  return {
    activePath: isDualPathKind(raw.activePath) ? raw.activePath : defaults.activePath,
    closedApi: {
      baseUrl: readString(closedApi.baseUrl, defaults.closedApi.baseUrl),
      apiKey: readString(closedApi.apiKey, defaults.closedApi.apiKey),
      model: readString(closedApi.model, defaults.closedApi.model),
    },
    openLocal: {
      pythonExe: readString(openLocal.pythonExe, defaults.openLocal.pythonExe),
      pythonPathExtra: readString(openLocal.pythonPathExtra, defaults.openLocal.pythonPathExtra ?? ''),
      serverScript: readString(openLocal.serverScript, '').trim() || defaults.openLocal.serverScript,
      modelPath: readString(openLocal.modelPath, defaults.openLocal.modelPath),
      adapterPath: readString(openLocal.adapterPath, defaults.openLocal.adapterPath),
      adapterProfile: readString(openLocal.adapterProfile, defaults.openLocal.adapterProfile),
      modelProfileId: readString(openLocal.modelProfileId, defaults.openLocal.modelProfileId),
      prefAdapterPath: readString(openLocal.prefAdapterPath, defaults.openLocal.prefAdapterPath),
      prefManifestPath: readString(openLocal.prefManifestPath, defaults.openLocal.prefManifestPath),
      minFreeVramMb: readPositiveInt(openLocal.minFreeVramMb, defaults.openLocal.minFreeVramMb),
      inferenceBackend: isInferenceBackend(openLocal.inferenceBackend) ? openLocal.inferenceBackend : defaults.openLocal.inferenceBackend,
      hardwareMode: isHardwareMode(openLocal.hardwareMode) ? openLocal.hardwareMode : defaults.openLocal.hardwareMode,
      llamaServerBin: readString(openLocal.llamaServerBin, defaults.openLocal.llamaServerBin),
      ggufModelPath: readString(openLocal.ggufModelPath, defaults.openLocal.ggufModelPath),
      ggufLoraPath: readString(openLocal.ggufLoraPath, defaults.openLocal.ggufLoraPath),
      continualAdapterPath: readString(openLocal.continualAdapterPath, defaults.openLocal.continualAdapterPath ?? ''),
      ggufControlVectorPath: readString(openLocal.ggufControlVectorPath, defaults.openLocal.ggufControlVectorPath ?? ''),
      ggufControlVectorScale: readOptionalControlVectorScale(openLocal.ggufControlVectorScale),
      ggufControlVectorLayerStart: readOptionalPositiveInt(openLocal.ggufControlVectorLayerStart),
      ggufControlVectorLayerEnd: readOptionalPositiveInt(openLocal.ggufControlVectorLayerEnd),
      llamaGpuLayers: readOptionalNonNegativeInt(openLocal.llamaGpuLayers),
      llamaCtxSize: readOptionalNonNegativeInt(openLocal.llamaCtxSize),
      llamaKvCacheType: isKvCacheType(openLocal.llamaKvCacheType) ? openLocal.llamaKvCacheType : undefined,
      idleSleepMinutes: readNonNegativeInt(openLocal.idleSleepMinutes, defaults.openLocal.idleSleepMinutes),
    },
    continual: {
      replayRatio: normalizeLoadedReplayRatio(continual.replayRatio, defaults.continual.replayRatio),
      autoTriggerThreshold: readPositiveInt(continual.autoTriggerThreshold, defaults.continual.autoTriggerThreshold),
      minDiverseTrajectories: readPositiveInt(continual.minDiverseTrajectories, defaults.continual.minDiverseTrajectories),
    },
    features: {
      replayGateStrict: readBoolean(features.replayGateStrict, defaults.features.replayGateStrict),
      freeToolCallingMode: readBoolean(features.freeToolCallingMode, defaults.features.freeToolCallingMode),
      personalStyleAdapterEnabled: readBoolean(features.personalStyleAdapterEnabled, defaults.features.personalStyleAdapterEnabled),
      externalDelegationEnabled: readBoolean(features.externalDelegationEnabled, defaults.features.externalDelegationEnabled),
      useLocalMainChatBrain: readBoolean(features.useLocalMainChatBrain, defaults.features.useLocalMainChatBrain),
      compactLocalContext: readBoolean(features.compactLocalContext, defaults.features.compactLocalContext),
      zeroVramRuleCompactor: readBoolean(features.zeroVramRuleCompactor, defaults.features.zeroVramRuleCompactor),
      live2dCooperativePause: readBoolean(features.live2dCooperativePause, defaults.features.live2dCooperativePause),
      personaControlVectorEnabled: readBoolean(features.personaControlVectorEnabled, defaults.features.personaControlVectorEnabled),
      projectMemoryEnabled: readBoolean(features.projectMemoryEnabled, defaults.features.projectMemoryEnabled ?? true),
    },
  }
}

export function loadDualPathConfig(userDataDir: string): DualPathConfig {
  const configPath = getDualPathConfigPath(userDataDir)
  if (!existsSync(configPath))
    return getDefaultDualPathConfig()

  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown
    return normalizeConfig(raw)
  }
  catch {
    return getDefaultDualPathConfig()
  }
}

export function saveDualPathConfig(
  userDataDir: string,
  update: DualPathConfigUpdatePayload,
): DualPathConfig {
  const current = loadDualPathConfig(userDataDir)

  if (update.activePath !== undefined && !isDualPathKind(update.activePath))
    throw new Error(`Invalid activePath "${String(update.activePath)}"`)

  if (update.continual?.replayRatio !== undefined) {
    const ratio = update.continual.replayRatio
    if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0.5 || ratio > 1)
      throw new RangeError(`replayRatio must be >= 0.5 and <= 1.0 (got ${String(ratio)})`)
  }

  if (update.openLocal?.minFreeVramMb !== undefined) {
    const vram = update.openLocal.minFreeVramMb
    if (typeof vram !== 'number' || !Number.isFinite(vram) || vram <= 0)
      throw new RangeError(`minFreeVramMb must be a positive number (got ${String(vram)})`)
  }

  if (update.continual?.autoTriggerThreshold !== undefined) {
    const threshold = update.continual.autoTriggerThreshold
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0)
      throw new RangeError(`autoTriggerThreshold must be a positive number (got ${String(threshold)})`)
  }

  if (update.continual?.minDiverseTrajectories !== undefined) {
    const minTraj = update.continual.minDiverseTrajectories
    if (typeof minTraj !== 'number' || !Number.isFinite(minTraj) || minTraj < 1)
      throw new RangeError(`minDiverseTrajectories must be a positive integer >= 1 (got ${String(minTraj)})`)
  }

  const next: DualPathConfig = {
    activePath: update.activePath ?? current.activePath,
    closedApi: {
      baseUrl: update.closedApi?.baseUrl !== undefined ? update.closedApi.baseUrl.trim() : current.closedApi.baseUrl,
      // Preserve existing secret when caller omits apiKey.
      apiKey: update.closedApi?.apiKey !== undefined ? update.closedApi.apiKey : current.closedApi.apiKey,
      model: update.closedApi?.model !== undefined ? update.closedApi.model.trim() : current.closedApi.model,
    },
    openLocal: {
      pythonExe: update.openLocal?.pythonExe !== undefined ? update.openLocal.pythonExe.trim() : current.openLocal.pythonExe,
      pythonPathExtra: update.openLocal?.pythonPathExtra !== undefined ? update.openLocal.pythonPathExtra.trim() : (current.openLocal.pythonPathExtra ?? ''),
      serverScript: update.openLocal?.serverScript !== undefined ? update.openLocal.serverScript.trim() || defaultServerScript() : current.openLocal.serverScript,
      modelPath: update.openLocal?.modelPath !== undefined ? update.openLocal.modelPath.trim() : current.openLocal.modelPath,
      adapterPath: update.openLocal?.adapterPath !== undefined ? update.openLocal.adapterPath.trim() : current.openLocal.adapterPath,
      adapterProfile: update.openLocal?.adapterProfile !== undefined ? update.openLocal.adapterProfile.trim() : current.openLocal.adapterProfile,
      modelProfileId: update.openLocal?.modelProfileId !== undefined ? update.openLocal.modelProfileId.trim() : current.openLocal.modelProfileId,
      prefAdapterPath: update.openLocal?.prefAdapterPath !== undefined ? update.openLocal.prefAdapterPath.trim() : current.openLocal.prefAdapterPath,
      prefManifestPath: update.openLocal?.prefManifestPath !== undefined ? update.openLocal.prefManifestPath.trim() : current.openLocal.prefManifestPath,
      minFreeVramMb: update.openLocal?.minFreeVramMb !== undefined ? Math.floor(update.openLocal.minFreeVramMb) : current.openLocal.minFreeVramMb,
      inferenceBackend: update.openLocal?.inferenceBackend !== undefined && isInferenceBackend(update.openLocal.inferenceBackend) ? update.openLocal.inferenceBackend : current.openLocal.inferenceBackend,
      hardwareMode: update.openLocal?.hardwareMode !== undefined && isHardwareMode(update.openLocal.hardwareMode) ? update.openLocal.hardwareMode : current.openLocal.hardwareMode,
      llamaServerBin: update.openLocal?.llamaServerBin !== undefined ? update.openLocal.llamaServerBin.trim() : current.openLocal.llamaServerBin,
      ggufModelPath: update.openLocal?.ggufModelPath !== undefined ? update.openLocal.ggufModelPath.trim() : current.openLocal.ggufModelPath,
      ggufLoraPath: update.openLocal?.ggufLoraPath !== undefined ? update.openLocal.ggufLoraPath.trim() : current.openLocal.ggufLoraPath,
      continualAdapterPath: update.openLocal?.continualAdapterPath !== undefined ? update.openLocal.continualAdapterPath.trim() : (current.openLocal.continualAdapterPath ?? ''),
      ggufControlVectorPath: update.openLocal?.ggufControlVectorPath !== undefined ? update.openLocal.ggufControlVectorPath.trim() : (current.openLocal.ggufControlVectorPath ?? ''),
      ggufControlVectorScale: update.openLocal?.ggufControlVectorScale !== undefined ? readOptionalControlVectorScale(update.openLocal.ggufControlVectorScale) : current.openLocal.ggufControlVectorScale,
      ggufControlVectorLayerStart: update.openLocal?.ggufControlVectorLayerStart !== undefined ? readOptionalPositiveInt(update.openLocal.ggufControlVectorLayerStart) : current.openLocal.ggufControlVectorLayerStart,
      ggufControlVectorLayerEnd: update.openLocal?.ggufControlVectorLayerEnd !== undefined ? readOptionalPositiveInt(update.openLocal.ggufControlVectorLayerEnd) : current.openLocal.ggufControlVectorLayerEnd,
      llamaGpuLayers: update.openLocal?.llamaGpuLayers !== undefined ? readOptionalNonNegativeInt(update.openLocal.llamaGpuLayers) : current.openLocal.llamaGpuLayers,
      llamaCtxSize: update.openLocal?.llamaCtxSize !== undefined ? readOptionalNonNegativeInt(update.openLocal.llamaCtxSize) : current.openLocal.llamaCtxSize,
      llamaKvCacheType: update.openLocal?.llamaKvCacheType !== undefined ? (isKvCacheType(update.openLocal.llamaKvCacheType) ? update.openLocal.llamaKvCacheType : undefined) : current.openLocal.llamaKvCacheType,
      idleSleepMinutes: update.openLocal?.idleSleepMinutes !== undefined ? readNonNegativeInt(update.openLocal.idleSleepMinutes, current.openLocal.idleSleepMinutes) : current.openLocal.idleSleepMinutes,
    },
    continual: {
      replayRatio: update.continual?.replayRatio !== undefined ? update.continual.replayRatio : current.continual.replayRatio,
      autoTriggerThreshold: update.continual?.autoTriggerThreshold !== undefined ? Math.floor(update.continual.autoTriggerThreshold) : current.continual.autoTriggerThreshold,
      minDiverseTrajectories: update.continual?.minDiverseTrajectories !== undefined ? Math.floor(update.continual.minDiverseTrajectories) : current.continual.minDiverseTrajectories,
    },
    features: {
      replayGateStrict: update.features?.replayGateStrict !== undefined ? Boolean(update.features.replayGateStrict) : current.features.replayGateStrict,
      freeToolCallingMode: update.features?.freeToolCallingMode !== undefined ? Boolean(update.features.freeToolCallingMode) : current.features.freeToolCallingMode,
      personalStyleAdapterEnabled: update.features?.personalStyleAdapterEnabled !== undefined ? Boolean(update.features.personalStyleAdapterEnabled) : current.features.personalStyleAdapterEnabled,
      externalDelegationEnabled: update.features?.externalDelegationEnabled !== undefined ? Boolean(update.features.externalDelegationEnabled) : current.features.externalDelegationEnabled,
      useLocalMainChatBrain: update.features?.useLocalMainChatBrain !== undefined ? Boolean(update.features.useLocalMainChatBrain) : current.features.useLocalMainChatBrain,
      compactLocalContext: update.features?.compactLocalContext !== undefined ? Boolean(update.features.compactLocalContext) : current.features.compactLocalContext,
      zeroVramRuleCompactor: update.features?.zeroVramRuleCompactor !== undefined ? Boolean(update.features.zeroVramRuleCompactor) : current.features.zeroVramRuleCompactor,
      live2dCooperativePause: update.features?.live2dCooperativePause !== undefined ? Boolean(update.features.live2dCooperativePause) : current.features.live2dCooperativePause,
      personaControlVectorEnabled: update.features?.personaControlVectorEnabled !== undefined ? Boolean(update.features.personaControlVectorEnabled) : current.features.personaControlVectorEnabled,
      projectMemoryEnabled: update.features?.projectMemoryEnabled !== undefined ? Boolean(update.features.projectMemoryEnabled) : (current.features.projectMemoryEnabled ?? true),
    },
  }

  const configPath = getDualPathConfigPath(userDataDir)
  mkdirSync(dirname(configPath), { recursive: true })
  const tmpPath = `${configPath}.${process.pid}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  try {
    renameSync(tmpPath, configPath)
  }
  catch {
    writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  }

  return next
}

export function toRedactedConfigView(cfg: DualPathConfig): DualPathConfigView {
  return {
    activePath: cfg.activePath,
    closedApi: {
      baseUrl: cfg.closedApi.baseUrl,
      hasApiKey: Boolean(cfg.closedApi.apiKey.trim()),
      model: cfg.closedApi.model,
    },
    openLocal: { ...cfg.openLocal },
    continual: { ...cfg.continual },
    features: { ...cfg.features },
  }
}
