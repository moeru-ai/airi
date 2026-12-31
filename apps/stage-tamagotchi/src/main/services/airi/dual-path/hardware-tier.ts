import type {
  DualPathHardwareTierSnapshot,
  DualPathTrainingBlockReason,
  DualPathTrainingReadinessSnapshot,
} from '../../../../shared/eventa/dual-path'

import { execFile } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_WDDM_RESERVE_MB = 1536
export const DEFAULT_MAX_TRAINING_GPU_UTIL_PCT = 60
export const DEFAULT_TRAINING_ACTIVATION_FLOOR_MB = 1800
export const DEFAULT_TRAINING_ACTIVATION_RATIO = 0.28
export const DEFAULT_TRAINING_WDDM_MARGIN_MB = 700
export const DEFAULT_TRAINING_VRAM_FALLBACK_MB = 8500

export interface HardwareVramReading {
  gpuName?: string
  vramTotalMb: number
  vramFreeMb: number
  gpuUtilizationPct?: number
}

export function classifyHardwareTier(reading: HardwareVramReading): DualPathHardwareTierSnapshot {
  const total = Number.isFinite(reading.vramTotalMb) ? Math.max(0, reading.vramTotalMb) : 0
  const free = Number.isFinite(reading.vramFreeMb) ? Math.max(0, reading.vramFreeMb) : 0
  const util = typeof reading.gpuUtilizationPct === 'number' && Number.isFinite(reading.gpuUtilizationPct)
    ? Math.max(0, Math.min(100, Math.round(reading.gpuUtilizationPct)))
    : undefined
  const base = {
    ...(reading.gpuName?.trim() ? { gpuName: reading.gpuName.trim() } : {}),
    vramTotalMb: Math.round(total),
    vramFreeMb: Math.round(free),
    ...(util !== undefined ? { gpuUtilizationPct: util } : {}),
    wddmReserveMb: DEFAULT_WDDM_RESERVE_MB,
    recommendedBackend: 'llama-gguf' as const,
  }

  if (total >= 11500 && free >= 6500) {
    return {
      ...base,
      tier: 'high',
      recommendedGpuLayers: 99,
      recommendedCtxSize: 8192,
      recommendedKvCache: 'q8_0',
      recommendedIdleSleepMinutes: 5,
    }
  }
  if (total >= 5800 && free >= 3000) {
    return {
      ...base,
      tier: 'mid',
      recommendedGpuLayers: 99,
      recommendedCtxSize: 4096,
      recommendedKvCache: 'q8_0',
      recommendedIdleSleepMinutes: 3,
    }
  }
  if (total >= 3600 && free >= 1600) {
    return {
      ...base,
      tier: 'low',
      recommendedGpuLayers: 24,
      recommendedCtxSize: 2048,
      recommendedKvCache: 'q4_0',
      recommendedIdleSleepMinutes: 2,
    }
  }
  return {
    ...base,
    tier: 'cpu',
    recommendedGpuLayers: 0,
    recommendedCtxSize: 2048,
    recommendedKvCache: 'q4_0',
    recommendedIdleSleepMinutes: 2,
  }
}

export function parseNvidiaSmiCsv(output: string): HardwareVramReading | undefined {
  const firstLine = output.split(/\r?\n/).map(line => line.trim()).find(Boolean)
  if (!firstLine)
    return undefined
  const parts = firstLine.split(',').map(part => part.trim())
  if (parts.length < 3)
    return undefined
  const gpuName = parts[0]
  const total = Number(parts[1])
  const free = Number(parts[2])
  if (!Number.isFinite(total) || !Number.isFinite(free))
    return undefined
  const rawUtil = parts.length >= 4 ? Number(parts[3]) : Number.NaN
  const gpuUtilizationPct = Number.isFinite(rawUtil) ? Math.max(0, Math.min(100, rawUtil)) : undefined
  return {
    gpuName,
    vramTotalMb: total,
    vramFreeMb: free,
    ...(gpuUtilizationPct !== undefined ? { gpuUtilizationPct } : {}),
  }
}

export function estimateModelWeightsMb(modelPath: string | undefined): number | undefined {
  const trimmed = modelPath?.trim()
  if (!trimmed)
    return undefined
  try {
    const st = statSync(trimmed)
    if (st.isFile())
      return st.size > 0 ? Math.round(st.size / (1024 * 1024)) : undefined
    if (!st.isDirectory())
      return undefined
    const entries = readdirSync(trimmed)
    let safetensorsBytes = 0
    let binBytes = 0
    for (const name of entries) {
      const lower = name.toLowerCase()
      if (lower.endsWith('.safetensors') && !lower.startsWith('adapter_')) {
        const entryStat = statSync(join(trimmed, name))
        if (entryStat.isFile())
          safetensorsBytes += entryStat.size
      }
      else if (lower.endsWith('.bin') && lower !== 'training_args.bin' && lower !== 'optimizer.bin') {
        const entryStat = statSync(join(trimmed, name))
        if (entryStat.isFile())
          binBytes += entryStat.size
      }
    }
    const totalBytes = safetensorsBytes > 0 ? safetensorsBytes : binBytes
    return totalBytes > 0 ? Math.round(totalBytes / (1024 * 1024)) : undefined
  }
  catch {
    return undefined
  }
}

export function estimateLlamaReclaimMb(ggufModelPath: string | undefined): number {
  const ggufMb = estimateModelWeightsMb(ggufModelPath)
  return ggufMb && ggufMb > 0 ? Math.round(ggufMb * 1.25) : 0
}

export function computeDynamicTrainingFreeVramMb(options: {
  modelWeightsMb?: number
  vramTotalMb?: number
  fallbackMinMb?: number
}): number {
  if (typeof options.modelWeightsMb === 'number' && Number.isFinite(options.modelWeightsMb) && options.modelWeightsMb > 0) {
    const bf16Estimate = Math.round(
      options.modelWeightsMb
      + Math.max(DEFAULT_TRAINING_ACTIVATION_FLOOR_MB, options.modelWeightsMb * DEFAULT_TRAINING_ACTIVATION_RATIO)
      + DEFAULT_TRAINING_WDDM_MARGIN_MB,
    )
    // Large models (>= 7B BF16 weights) that exceed BF16 VRAM capacity train in 4-bit NF4 QLoRA
    // (~30% of BF16 weight footprint including non-quantized embeddings/lm_head/norms).
    if (
      typeof options.vramTotalMb === 'number'
      && Number.isFinite(options.vramTotalMb)
      && options.vramTotalMb >= 8000
      && bf16Estimate > options.vramTotalMb
    ) {
      const qloraWeightsMb = Math.round(options.modelWeightsMb * 0.30)
      return Math.round(
        qloraWeightsMb
        + Math.max(DEFAULT_TRAINING_ACTIVATION_FLOOR_MB, qloraWeightsMb * 0.35)
        + DEFAULT_TRAINING_WDDM_MARGIN_MB,
      )
    }
    return bf16Estimate
  }
  const fallback = options.fallbackMinMb ?? DEFAULT_TRAINING_VRAM_FALLBACK_MB
  if (typeof options.vramTotalMb === 'number' && Number.isFinite(options.vramTotalMb) && options.vramTotalMb > 0)
    return Math.min(fallback, Math.round(options.vramTotalMb * 0.7))
  return fallback
}

export function evaluateTrainingReadiness(params: {
  tier?: DualPathHardwareTierSnapshot
  modelPath?: string
  ggufModelPath?: string
  llamaRunning?: boolean
  minFreeVramOverrideMb?: number
  maxGpuUtilPct?: number
}): DualPathTrainingReadinessSnapshot {
  const modelWeightsMb = estimateModelWeightsMb(params.modelPath)
  const requiredFreeVramMb = (
    typeof params.minFreeVramOverrideMb === 'number'
    && Number.isFinite(params.minFreeVramOverrideMb)
    && params.minFreeVramOverrideMb >= 0
  )
    ? Math.floor(params.minFreeVramOverrideMb)
    : computeDynamicTrainingFreeVramMb({ modelWeightsMb, vramTotalMb: params.tier?.vramTotalMb })
  const maxGpuUtilPct = (
    typeof params.maxGpuUtilPct === 'number'
    && Number.isFinite(params.maxGpuUtilPct)
    && params.maxGpuUtilPct >= 0
  )
    ? Math.floor(params.maxGpuUtilPct)
    : DEFAULT_MAX_TRAINING_GPU_UTIL_PCT
  const reclaimMb = params.llamaRunning ? estimateLlamaReclaimMb(params.ggufModelPath) : 0
  const vramTotalMb = params.tier && params.tier.vramTotalMb > 0 ? Math.round(params.tier.vramTotalMb) : undefined
  const estimatedFreeAfterSleepMb = vramTotalMb !== undefined && params.tier
    ? Math.min(vramTotalMb, Math.round(params.tier.vramFreeMb + reclaimMb))
    : undefined
  const gpuUtilizationPct = typeof params.tier?.gpuUtilizationPct === 'number' && Number.isFinite(params.tier.gpuUtilizationPct)
    ? Math.round(params.tier.gpuUtilizationPct)
    : undefined

  let blockReason: DualPathTrainingBlockReason | undefined
  if (requiredFreeVramMb > 0 && vramTotalMb !== undefined && requiredFreeVramMb > vramTotalMb)
    blockReason = 'insufficient_total_vram'
  else if (requiredFreeVramMb > 0 && estimatedFreeAfterSleepMb !== undefined && estimatedFreeAfterSleepMb < requiredFreeVramMb)
    blockReason = 'insufficient_free_vram'
  else if (maxGpuUtilPct > 0 && gpuUtilizationPct !== undefined && gpuUtilizationPct >= maxGpuUtilPct)
    blockReason = 'gpu_busy'

  return {
    ...(modelWeightsMb !== undefined ? { modelWeightsMb } : {}),
    requiredFreeVramMb,
    ...(estimatedFreeAfterSleepMb !== undefined ? { estimatedFreeAfterSleepMb } : {}),
    ...(vramTotalMb !== undefined ? { vramTotalMb } : {}),
    ...(gpuUtilizationPct !== undefined ? { gpuUtilizationPct } : {}),
    maxGpuUtilPct,
    canTrainNow: !blockReason,
    ...(blockReason ? { blockReason } : {}),
  }
}

export interface ProbeHardwareTierOptions {
  queryNvidiaSmi?: () => Promise<string>
  timeoutMs?: number
}

export async function probeHardwareTier(options: ProbeHardwareTierOptions = {}): Promise<DualPathHardwareTierSnapshot> {
  try {
    const raw = options.queryNvidiaSmi
      ? await options.queryNvidiaSmi()
      : (await execFileAsync(
          'nvidia-smi',
          ['--query-gpu=name,memory.total,memory.free,utilization.gpu', '--format=csv,noheader,nounits'],
          { timeout: options.timeoutMs ?? 2_000, windowsHide: true },
        )).stdout
    const reading = parseNvidiaSmiCsv(raw)
    if (reading)
      return classifyHardwareTier(reading)
  }
  catch {
    // No NVIDIA GPU or nvidia-smi unavailable — fall back cleanly to cpu tier.
  }
  return classifyHardwareTier({ vramTotalMb: 0, vramFreeMb: 0 })
}
