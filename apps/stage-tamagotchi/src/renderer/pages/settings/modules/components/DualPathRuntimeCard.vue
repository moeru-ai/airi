<script setup lang="ts">
import type { PortablePreferenceRule, UserPreferenceProfile } from '@proj-airi/computer-use-mcp'

import type {
  DualPathCompilePersonaVectorResponse,
  DualPathConfigView,
  DualPathContinualUpdateResponse,
  DualPathDelegateOnceResponse,
  DualPathExportBundleResponse,
  DualPathGpuServerState,
  DualPathHardwareMode,
  DualPathInferenceBackend,
  DualPathKind,
  DualPathPrefStatusResponse,
  DualPathRuntimeStatus,
} from '../../../../../shared/eventa'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { Alert, Button, SettingsCard } from '@proj-airi/ui'
import { computed, onMounted, ref } from 'vue'

import {
  electronDualPathCompilePersonaVector,
  electronDualPathDelegateOnce,
  electronDualPathExportBundle,
  electronDualPathGetConfig,
  electronDualPathGetPrefStatus,
  electronDualPathGetStatus,
  electronDualPathGetUserPreferences,
  electronDualPathRevokePreference,
  electronDualPathRunContinualUpdate,
  electronDualPathSaveConfig,
  electronDualPathSaveUserPreferences,
  electronDualPathSleepGpuServer,
  electronDualPathStartGpuServer,
  electronDualPathStopGpuServer,
  electronDualPathSwitchPath,
} from '../../../../../shared/eventa'

const CANONICAL_PREFERENCE_RULES = {
  directness: {
    id: 'pref:directness',
    category: 'style' as const,
    rule: 'State conclusions and actions directly; cut small talk and redundant buildup.',
  },
  avoidDefensiveLanguage: {
    id: 'pref:avoid_defensive_language',
    category: 'style' as const,
    rule: 'Avoid defensive wording, over-apologizing, or blame-shifting; state the facts and the next step directly.',
  },
  proactiveExecution: {
    id: 'pref:proactive_execution',
    category: 'workflow' as const,
    rule: 'Within the explicit scope, proactively push observations, verification, and low-risk steps without asking for approval repeatedly.',
  },
} as const

const CANONICAL_RULE_ID_SET = new Set<string>(Object.values(CANONICAL_PREFERENCE_RULES).map(item => item.id))

const invokeGetConfig = useElectronEventaInvoke(electronDualPathGetConfig)
const invokeSaveConfig = useElectronEventaInvoke(electronDualPathSaveConfig)
const invokeGetStatus = useElectronEventaInvoke(electronDualPathGetStatus)
const invokeGetPrefStatus = useElectronEventaInvoke(electronDualPathGetPrefStatus)
const invokeRevokePreference = useElectronEventaInvoke(electronDualPathRevokePreference)
const invokeSwitchPath = useElectronEventaInvoke(electronDualPathSwitchPath)
const invokeStartGpuServer = useElectronEventaInvoke(electronDualPathStartGpuServer)
const invokeStopGpuServer = useElectronEventaInvoke(electronDualPathStopGpuServer)
const invokeSleepGpuServer = useElectronEventaInvoke(electronDualPathSleepGpuServer)
const invokeRunContinualUpdate = useElectronEventaInvoke(electronDualPathRunContinualUpdate)
const invokeDelegateOnce = useElectronEventaInvoke(electronDualPathDelegateOnce)
const invokeExportBundle = useElectronEventaInvoke(electronDualPathExportBundle)
const invokeCompilePersonaVector = useElectronEventaInvoke(electronDualPathCompilePersonaVector)
const invokeGetUserPreferences = useElectronEventaInvoke(electronDualPathGetUserPreferences)
const invokeSaveUserPreferences = useElectronEventaInvoke(electronDualPathSaveUserPreferences)

const config = ref<DualPathConfigView>()
const status = ref<DualPathRuntimeStatus>()
const prefStatus = ref<DualPathPrefStatusResponse>()
const continualResult = ref<DualPathContinualUpdateResponse>()
const delegationTestResult = ref<DualPathDelegateOnceResponse>()
const exportBundleResult = ref<DualPathExportBundleResponse>()
const personaCompileResult = ref<DualPathCompilePersonaVectorResponse>()
const userPreferences = ref<UserPreferenceProfile>()

const apiKeyDraft = ref('')
const baseUrlDraft = ref('')
const modelDraft = ref('')
const pythonExeDraft = ref('')
const serverScriptDraft = ref('')
const modelProfileIdDraft = ref('')
const modelPathDraft = ref('')
const prefAdapterPathDraft = ref('')
const prefManifestPathDraft = ref('')
const freeToolCallingModeDraft = ref(true)
const personalStyleAdapterEnabledDraft = ref(false)
const externalDelegationEnabledDraft = ref(false)
const useLocalMainChatBrainDraft = ref(false)
const compactLocalContextDraft = ref(true)
const zeroVramRuleCompactorDraft = ref(true)
const live2dCooperativePauseDraft = ref(true)
const inferenceBackendDraft = ref<DualPathInferenceBackend>('llama-gguf')
const hardwareModeDraft = ref<DualPathHardwareMode>('consumer-auto')
const llamaServerBinDraft = ref('')
const ggufModelPathDraft = ref('')
const ggufLoraPathDraft = ref('')
const personaControlVectorEnabledDraft = ref(false)
const ggufControlVectorPathDraft = ref('')
const ggufControlVectorScaleDraft = ref('')
const ggufControlVectorLayerStartDraft = ref('')
const ggufControlVectorLayerEndDraft = ref('')
const idleSleepMinutesDraft = ref('3')
const replayRatioDraft = ref('0.5')
const minDiverseTrajectoriesDraft = ref('5')

const prefDirectnessDraft = ref(false)
const prefAvoidDefensiveDraft = ref(false)
const prefProactiveExecutionDraft = ref(false)
const prefCustomRulesDraft = ref('')

const busyAction = ref<string>('')
const errorMessage = ref('')
const infoMessage = ref('')

const GPU_BADGE_CLASSES: Record<DualPathGpuServerState, string> = {
  running: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  starting: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  sleeping: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  error: 'bg-red-500/15 text-red-700 dark:text-red-300',
  stopped: 'bg-neutral-400/20 text-neutral-600 dark:text-neutral-300',
}

const GPU_STATE_LABELS: Record<DualPathGpuServerState, string> = {
  running: 'Running',
  starting: 'Starting',
  sleeping: 'Sleeping (0 MiB)',
  error: 'Error',
  stopped: 'Stopped',
}

const activeGgufLoraName = computed(() => {
  const raw = status.value?.gpuServer?.activeGgufLoraPath?.trim()
  if (!raw)
    return ''
  const parts = raw.split(/[\\/]/)
  return parts[parts.length - 1] || raw
})

const activeControlVectorBadge = computed(() => {
  const raw = status.value?.gpuServer?.activeControlVectorPath?.trim()
  if (!raw)
    return ''
  const scale = status.value?.gpuServer?.activeControlVectorScale
  return scale !== undefined ? `Persona vector: scale=${scale}` : 'Persona vector: mounted'
})

const weeklyAutonomyCurve = computed(() => status.value?.weeklyAutonomyCurve ?? [])

function formatPercent(rate: number | undefined): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate))
    return '-'
  return `${Math.round(rate * 1000) / 10}%`
}

const hardwareTierBadge = computed(() => {
  const tier = status.value?.hardwareTier
  if (!tier)
    return ''
  const labels: Record<string, string> = {
    high: 'High ≥12G',
    mid: 'Mid 6-8G',
    low: 'Low 4G',
    cpu: 'CPU',
  }
  return `${labels[tier.tier] ?? tier.tier} (${Math.round(tier.vramFreeMb)}/${Math.round(tier.vramTotalMb)} MiB)`
})

const activePath = computed<DualPathKind>(() => status.value?.activePath ?? config.value?.activePath ?? 'closed-api')
const gpuState = computed<DualPathGpuServerState>(() => status.value?.gpuServer.state ?? 'stopped')
const isBusy = computed(() => busyAction.value.length > 0)
const isGpuRunning = computed(() => gpuState.value === 'running')

const vramSummary = computed(() => {
  const gpu = status.value?.gpuServer
  if (!gpu)
    return '-'
  const allocated = typeof gpu.vramAllocatedMb === 'number' ? `${Math.round(gpu.vramAllocatedMb)} MiB` : '-'
  const free = typeof gpu.vramFreeMb === 'number' ? `${Math.round(gpu.vramFreeMb)} MiB` : '-'
  return `Allocated ${allocated} / Free ${free}`
})

const hooksSummary = computed(() => {
  const hooks = status.value?.gpuServer.hooksActive
  return typeof hooks === 'number' ? String(hooks) : '-'
})

const isL4MergedProfile = computed(() =>
  (modelProfileIdDraft.value ?? '').trim() === 'qwen2.5-3b-l4-merged',
)

const isLocalMainChatRouted = computed(() =>
  activePath.value === 'open-local' && Boolean(config.value?.features?.useLocalMainChatBrain),
)

const diverseTrajectoryCount = computed(() => status.value?.diverseSftTrajectoryCount ?? 0)
const minDiverseTarget = computed(() =>
  status.value?.minDiverseTrajectories ?? config.value?.continual?.minDiverseTrajectories ?? 5,
)
const isContinualReady = computed(() =>
  minDiverseTarget.value > 0 && diverseTrajectoryCount.value >= minDiverseTarget.value,
)
const trainingReadiness = computed(() => status.value?.trainingReadiness)
const isTrainingBlockedByGpu = computed(() => trainingReadiness.value?.canTrainNow === false)
const trainingReadinessWarning = computed(() => {
  const readiness = trainingReadiness.value
  if (!readiness || readiness.canTrainNow)
    return ''
  const modelNote = readiness.modelWeightsMb ? ` (model weights ~${readiness.modelWeightsMb} MiB)` : ''
  if (readiness.blockReason === 'insufficient_total_vram')
    return `The GPU's total VRAM (${readiness.vramTotalMb ?? '-'} MiB) is not enough to train this model in BF16${modelNote}; the dynamic estimate needs ${readiness.requiredFreeVramMb} MiB.`
  if (readiness.blockReason === 'gpu_busy')
    return `GPU compute load is high (${readiness.gpuUtilizationPct ?? '-'}% ≥ ${readiness.maxGpuUtilPct}%). If a game or rendering task is running, trigger this when the GPU is idle.`
  return `Estimated free VRAM is low (~${readiness.estimatedFreeAfterSleepMb ?? '-'} / ${readiness.requiredFreeVramMb} MiB after sleeping the inference service${modelNote}). If a game or other high-VRAM app is running, close it before triggering.`
})

const missingOnboardingFields = computed(() => {
  const missing: string[] = []
  if (inferenceBackendDraft.value === 'llama-gguf') {
    if (!(llamaServerBinDraft.value ?? '').trim())
      missing.push('llamaServerBin')
    if (!(ggufModelPathDraft.value ?? '').trim())
      missing.push('ggufModelPath')
  }
  else {
    if (!(modelPathDraft.value ?? '').trim())
      missing.push('modelPath')
    if (!(pythonExeDraft.value ?? '').trim())
      missing.push('pythonExe')
  }
  return missing
})

const lastDelegation = computed(() => status.value?.lastDelegation)
const taskState = computed(() => status.value?.taskState)

const prefSummary = computed(() => {
  const pref = prefStatus.value
  if (!pref)
    return '-'
  const loaded = pref.loaded ? 'Loaded' : 'Not loaded'
  const veto = pref.vetoApproved === false ? ' / vetoed' : (pref.vetoApproved === true ? ' / approved' : '')
  return `${loaded} (rev=${pref.preferenceRevision}, hooks=${pref.activeHooks ?? 0})${veto}`
})

function syncDrafts(next: DualPathConfigView) {
  config.value = next
  baseUrlDraft.value = next?.closedApi?.baseUrl ?? ''
  modelDraft.value = next?.closedApi?.model ?? ''
  pythonExeDraft.value = next?.openLocal?.pythonExe ?? ''
  serverScriptDraft.value = next?.openLocal?.serverScript ?? ''
  modelProfileIdDraft.value = next?.openLocal?.modelProfileId ?? ''
  modelPathDraft.value = next?.openLocal?.modelPath ?? ''
  prefAdapterPathDraft.value = next?.openLocal?.prefAdapterPath ?? ''
  prefManifestPathDraft.value = next?.openLocal?.prefManifestPath ?? ''
  freeToolCallingModeDraft.value = next?.features?.freeToolCallingMode ?? true
  personalStyleAdapterEnabledDraft.value = next?.features?.personalStyleAdapterEnabled ?? false
  externalDelegationEnabledDraft.value = next?.features?.externalDelegationEnabled ?? false
  useLocalMainChatBrainDraft.value = next?.features?.useLocalMainChatBrain ?? false
  compactLocalContextDraft.value = next?.features?.compactLocalContext ?? true
  zeroVramRuleCompactorDraft.value = next?.features?.zeroVramRuleCompactor ?? true
  live2dCooperativePauseDraft.value = next?.features?.live2dCooperativePause ?? true
  inferenceBackendDraft.value = next?.openLocal?.inferenceBackend ?? 'llama-gguf'
  hardwareModeDraft.value = next?.openLocal?.hardwareMode ?? 'consumer-auto'
  llamaServerBinDraft.value = next?.openLocal?.llamaServerBin ?? ''
  ggufModelPathDraft.value = next?.openLocal?.ggufModelPath ?? ''
  ggufLoraPathDraft.value = next?.openLocal?.ggufLoraPath ?? ''
  personaControlVectorEnabledDraft.value = next?.features?.personaControlVectorEnabled ?? false
  ggufControlVectorPathDraft.value = next?.openLocal?.ggufControlVectorPath ?? ''
  ggufControlVectorScaleDraft.value = next?.openLocal?.ggufControlVectorScale !== undefined
    ? String(next.openLocal.ggufControlVectorScale)
    : ''
  ggufControlVectorLayerStartDraft.value = next?.openLocal?.ggufControlVectorLayerStart !== undefined
    ? String(next.openLocal.ggufControlVectorLayerStart)
    : ''
  ggufControlVectorLayerEndDraft.value = next?.openLocal?.ggufControlVectorLayerEnd !== undefined
    ? String(next.openLocal.ggufControlVectorLayerEnd)
    : ''
  idleSleepMinutesDraft.value = String(next?.openLocal?.idleSleepMinutes ?? 3)
  replayRatioDraft.value = String(next?.continual?.replayRatio ?? 0.5)
  minDiverseTrajectoriesDraft.value = String(next?.continual?.minDiverseTrajectories ?? 5)
}

function syncUserPreferences(profile: UserPreferenceProfile) {
  userPreferences.value = profile
  const rules = Array.isArray(profile?.rules) ? profile.rules : []
  const byId = new Map(rules.map(rule => [rule.id, rule]))
  prefDirectnessDraft.value = byId.get(CANONICAL_PREFERENCE_RULES.directness.id)?.enabled === true
  prefAvoidDefensiveDraft.value = byId.get(CANONICAL_PREFERENCE_RULES.avoidDefensiveLanguage.id)?.enabled === true
  prefProactiveExecutionDraft.value = byId.get(CANONICAL_PREFERENCE_RULES.proactiveExecution.id)?.enabled === true
  prefCustomRulesDraft.value = rules
    .filter(rule => rule.enabled && !CANONICAL_RULE_ID_SET.has(rule.id))
    .map(rule => rule.rule)
    .join('\n')
}

async function refreshAll() {
  const [nextConfig, nextStatus, nextPref, nextUserPrefs] = await Promise.all([
    invokeGetConfig(),
    invokeGetStatus(),
    invokeGetPrefStatus(),
    invokeGetUserPreferences(undefined).catch(() => undefined),
  ])
  syncDrafts(nextConfig)
  status.value = nextStatus
  prefStatus.value = nextPref
  if (nextUserPrefs)
    syncUserPreferences(nextUserPrefs)
}

async function runAction(name: string, fn: () => Promise<void>) {
  busyAction.value = name
  errorMessage.value = ''
  infoMessage.value = ''
  try {
    await fn()
  }
  catch (error) {
    errorMessage.value = errorMessageFrom(error) ?? 'Unknown error'
  }
  finally {
    busyAction.value = ''
  }
}

async function handleSwitchPath(path: DualPathKind) {
  await runAction(`switch:${path}`, async () => {
    status.value = await invokeSwitchPath({ path })
    if (config.value)
      config.value = { ...config.value, activePath: path }
    infoMessage.value = path === 'closed-api' ? 'Switched to the closed-source API path' : 'Switched to the local GPU path'
  })
}

async function handleStartGpu() {
  await runAction('gpu:start', async () => {
    const gpuServer = await invokeStartGpuServer()
    if (status.value)
      status.value = { ...status.value, gpuServer }
    else
      status.value = await invokeGetStatus()
    infoMessage.value = 'Local GPU inference server started'
  })
}

async function handleStopGpu() {
  await runAction('gpu:stop', async () => {
    const gpuServer = await invokeStopGpuServer()
    if (status.value)
      status.value = { ...status.value, gpuServer }
    else
      status.value = await invokeGetStatus()
    infoMessage.value = 'Local GPU inference server stopped'
  })
}

async function handleSleepGpu() {
  await runAction('gpu:sleep', async () => {
    const gpuServer = await invokeSleepGpuServer()
    if (status.value)
      status.value = { ...status.value, gpuServer }
    else
      status.value = await invokeGetStatus()
    infoMessage.value = 'Local inference server slept and released VRAM (0 MiB)'
  })
}

async function handleSaveConfig() {
  await runAction('config:save', async () => {
    const parsedRatio = Number(replayRatioDraft.value)
    const parsedMinTraj = Number(minDiverseTrajectoriesDraft.value)
    const continualUpdate = {
      ...(Number.isFinite(parsedRatio) ? { replayRatio: parsedRatio } : {}),
      ...(Number.isFinite(parsedMinTraj) && parsedMinTraj >= 1 ? { minDiverseTrajectories: Math.floor(parsedMinTraj) } : {}),
    }
    const next = await invokeSaveConfig({
      closedApi: {
        baseUrl: baseUrlDraft.value.trim(),
        model: modelDraft.value.trim(),
        // Only send apiKey when user explicitly enters a new value.
        ...(apiKeyDraft.value.trim() ? { apiKey: apiKeyDraft.value.trim() } : {}),
      },
      openLocal: {
        pythonExe: pythonExeDraft.value.trim(),
        serverScript: serverScriptDraft.value.trim(),
        modelProfileId: modelProfileIdDraft.value.trim(),
        modelPath: modelPathDraft.value.trim(),
        prefAdapterPath: prefAdapterPathDraft.value.trim(),
        prefManifestPath: prefManifestPathDraft.value.trim(),
        inferenceBackend: inferenceBackendDraft.value,
        hardwareMode: hardwareModeDraft.value,
        llamaServerBin: llamaServerBinDraft.value.trim(),
        ggufModelPath: ggufModelPathDraft.value.trim(),
        ggufLoraPath: ggufLoraPathDraft.value.trim(),
        ggufControlVectorPath: ggufControlVectorPathDraft.value.trim(),
        ...(Number.isFinite(Number(ggufControlVectorScaleDraft.value)) && Number(ggufControlVectorScaleDraft.value) > 0
          ? { ggufControlVectorScale: Number(ggufControlVectorScaleDraft.value) }
          : {}),
        ...(Number.isFinite(Number(ggufControlVectorLayerStartDraft.value)) && Number(ggufControlVectorLayerStartDraft.value) >= 1
          ? { ggufControlVectorLayerStart: Math.floor(Number(ggufControlVectorLayerStartDraft.value)) }
          : {}),
        ...(Number.isFinite(Number(ggufControlVectorLayerEndDraft.value)) && Number(ggufControlVectorLayerEndDraft.value) >= 1
          ? { ggufControlVectorLayerEnd: Math.floor(Number(ggufControlVectorLayerEndDraft.value)) }
          : {}),
        idleSleepMinutes: Number.isFinite(Number(idleSleepMinutesDraft.value)) ? Math.max(0, Math.floor(Number(idleSleepMinutesDraft.value))) : 3,
      },
      continual: Object.keys(continualUpdate).length > 0 ? continualUpdate : undefined,
      features: {
        freeToolCallingMode: freeToolCallingModeDraft.value,
        personalStyleAdapterEnabled: personalStyleAdapterEnabledDraft.value,
        externalDelegationEnabled: externalDelegationEnabledDraft.value,
        useLocalMainChatBrain: useLocalMainChatBrainDraft.value,
        compactLocalContext: compactLocalContextDraft.value,
        zeroVramRuleCompactor: zeroVramRuleCompactorDraft.value,
        live2dCooperativePause: live2dCooperativePauseDraft.value,
        personaControlVectorEnabled: personaControlVectorEnabledDraft.value,
      },
    })
    syncDrafts(next)
    apiKeyDraft.value = ''
    const [nextStatus, nextPref] = await Promise.all([
      invokeGetStatus(),
      invokeGetPrefStatus(),
    ])
    status.value = nextStatus
    prefStatus.value = nextPref
    infoMessage.value = 'Dual-path configuration saved'
  })
}

async function handleDetachGgufLora() {
  await runAction('lora:detach', async () => {
    const wasRunning = isGpuRunning.value
    const next = await invokeSaveConfig({
      openLocal: { ggufLoraPath: '', continualAdapterPath: '' },
    })
    syncDrafts(next)
    if (wasRunning) {
      await invokeStopGpuServer()
      await invokeStartGpuServer()
    }
    await refreshAll()
    infoMessage.value = wasRunning
      ? 'Detached the GGUF LoRA and restarted the local inference server'
      : 'Cleared the GGUF LoRA configuration'
  })
}

async function handleRevokePreference() {
  await runAction('pref:revoke', async () => {
    const res = await invokeRevokePreference({ reason: 'user_settings_revoke' })
    await refreshAll()
    if (res.ok)
      infoMessage.value = `Revoked the personal preference adapter (rev=${res.preferenceRevision})`
    else
      errorMessage.value = res.error ?? 'Failed to revoke the personal preference adapter'
  })
}

async function handleSaveUserPreferences() {
  await runAction('pref:save', async () => {
    const now = new Date().toISOString()
    const rules: PortablePreferenceRule[] = [
      {
        id: CANONICAL_PREFERENCE_RULES.directness.id,
        scope: 'global',
        category: CANONICAL_PREFERENCE_RULES.directness.category,
        rule: CANONICAL_PREFERENCE_RULES.directness.rule,
        confidence: 1,
        source: 'explicit_user',
        enabled: prefDirectnessDraft.value,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: CANONICAL_PREFERENCE_RULES.avoidDefensiveLanguage.id,
        scope: 'global',
        category: CANONICAL_PREFERENCE_RULES.avoidDefensiveLanguage.category,
        rule: CANONICAL_PREFERENCE_RULES.avoidDefensiveLanguage.rule,
        confidence: 1,
        source: 'explicit_user',
        enabled: prefAvoidDefensiveDraft.value,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: CANONICAL_PREFERENCE_RULES.proactiveExecution.id,
        scope: 'global',
        category: CANONICAL_PREFERENCE_RULES.proactiveExecution.category,
        rule: CANONICAL_PREFERENCE_RULES.proactiveExecution.rule,
        confidence: 1,
        source: 'explicit_user',
        enabled: prefProactiveExecutionDraft.value,
        createdAt: now,
        updatedAt: now,
      },
    ]

    const customLines = prefCustomRulesDraft.value
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    customLines.forEach((line, index) => {
      rules.push({
        id: `pref:custom:${index + 1}`,
        scope: 'global',
        category: 'style',
        rule: line,
        confidence: 1,
        source: 'explicit_user',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
    })

    const saved = await invokeSaveUserPreferences({ rules })
    syncUserPreferences(saved)
    infoMessage.value = `Saved portable collaboration preferences (rev=${saved.revision})`
  })
}

async function handleTestDelegation() {
  await runAction('delegation:test', async () => {
    const res = await invokeDelegateOnce({
      scope: 'settings_redaction_probe',
      allowExternalEgress: true,
      systemPrompt: 'Return brief read-only advice confirming whether redacted fields were received safely.',
      userPrompt: 'Redaction probe token=sk-test-probe-redacted api_key=dummy-secret-value. Suggest next observation step.',
    })
    delegationTestResult.value = res
    status.value = await invokeGetStatus()
    if (res.ok && res.accepted)
      infoMessage.value = `Redacted external delegation test finished (redactedFieldCount=${res.redactedFieldCount ?? 0})`
    else
      errorMessage.value = res.error ?? res.reason ?? 'Redacted external delegation test did not pass'
  })
}

async function handleExportBundle() {
  await runAction('continual:export', async () => {
    const res = await invokeExportBundle(undefined)
    exportBundleResult.value = res
    if (res.ok)
      infoMessage.value = `Exported the portable experience bundle (records=${res.recordCount ?? 0})`
    else
      errorMessage.value = res.error ?? 'Failed to export the portable experience bundle'
  })
}

async function handleCompilePersonaVector() {
  await runAction('persona:compile', async () => {
    const res = await invokeCompilePersonaVector({
      modelPath: modelPathDraft.value.trim() || undefined,
    })
    personaCompileResult.value = res
    await refreshAll()
    if (res.ok)
      infoMessage.value = `Orthogonal persona vector compiled and enabled (scale=${res.recommendedScale ?? '-'}, max|cos|=${res.maxAbsCosAfter?.toExponential(2) ?? '-'})`
    else
      errorMessage.value = res.error ?? 'Failed to compile the orthogonal persona vector'
  })
}

async function handleRunContinualUpdate() {
  await runAction('continual:update', async () => {
    const parsedRatio = Number(replayRatioDraft.value)
    const result = await invokeRunContinualUpdate({
      replayRatio: Number.isFinite(parsedRatio) ? parsedRatio : 0.5,
    })
    continualResult.value = result
    await refreshAll()
    if (result.ok)
      infoMessage.value = result.gatePassed ? 'Continual learning (LoRA / LoReFT) 5-gate update passed' : 'Continual learning update finished (gate not passed)'
    else
      errorMessage.value = result.error ?? 'Continual learning update failed'
  })
}

async function handleRefresh() {
  await runAction('refresh', async () => {
    await refreshAll()
  })
}

onMounted(() => {
  void handleRefresh()
})
</script>

<template>
  <SettingsCard data-testid="dual-path-runtime-card">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div class="flex flex-col gap-1">
        <h3 class="text-sm font-semibold">
          Dual-Path Computer Use Runtime
        </h3>
        <p class="text-xs text-neutral-500 dark:text-neutral-400">
          Hot-switch between the closed-source API and a local CUDA GPU running standalone L4 BF16 (with an optional, revocable `pref_l4` personal-style adapter), preserving pending-operation locks and cognitive-sidecar state.
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span class="rounded-full bg-primary-500/15 px-2.5 py-0.5 text-primary-700 font-medium dark:text-primary-300">
          Active path: {{ activePath === 'closed-api' ? 'Closed-source API (closed-api)' : 'Local GPU (open-local)' }}
        </span>
        <span
          v-if="hardwareTierBadge"
          data-testid="hardware-tier-badge"
          class="rounded-full bg-indigo-500/15 px-2.5 py-0.5 text-indigo-700 font-medium dark:text-indigo-300"
        >
          Tier: {{ hardwareTierBadge }}
        </span>
        <span
          v-if="isLocalMainChatRouted"
          data-testid="local-main-chat-badge"
          class="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-emerald-700 font-medium dark:text-emerald-300"
        >
          Main chat routed to the local RTX 4070 Ti
        </span>
        <span
          class="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium"
          :class="GPU_BADGE_CLASSES[gpuState]"
        >
          <span class="size-1.5 rounded-full bg-current opacity-80" />
          GPU: {{ GPU_STATE_LABELS[gpuState] }}
        </span>
        <span
          v-if="activeGgufLoraName"
          class="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-amber-700 font-medium font-mono dark:text-amber-300"
          :title="status?.gpuServer?.activeGgufLoraPath"
        >
          LoRA: {{ activeGgufLoraName }}
        </span>
        <span
          v-if="activeControlVectorBadge"
          data-testid="active-control-vector-badge"
          class="inline-flex items-center gap-1 rounded-full bg-fuchsia-500/15 px-2.5 py-0.5 text-fuchsia-700 font-medium font-mono dark:text-fuchsia-300"
          :title="status?.gpuServer?.activeControlVectorPath"
        >
          {{ activeControlVectorBadge }}
        </span>
      </div>
    </div>

    <Alert v-if="missingOnboardingFields.length > 0" tone="warning" title="Local GPU startup configuration incomplete" live="polite">
      <div class="text-xs">
        Not yet configured: {{ missingOnboardingFields.join(', ') }}. To use local 3B inference or an offline main brain, fill in the Python executable path and the local model weights directory, then save.
      </div>
    </Alert>

    <Alert
      v-if="isContinualReady && !continualResult?.gatePassed && !isBusy"
      :tone="isTrainingBlockedByGpu ? 'warning' : 'info'"
      title="Enough experience saved; the local model can be upgraded manually"
      data-testid="continual-ready-hint"
      live="polite"
    >
      <div class="text-xs">
        Accumulated {{ diverseTrajectoryCount }}/{{ minDiverseTarget }} diverse verified trajectories. The system never silently occupies the GPU in the background; when idle, click "Trigger continual learning update" below to train and hot-attach automatically (about 3-4 minutes, with VRAM ≥ {{ trainingReadiness?.requiredFreeVramMb ?? '-' }} MiB verified dynamically before training<span v-if="trainingReadiness?.modelWeightsMb">, model weights ~{{ trainingReadiness.modelWeightsMb }} MiB</span>).
        <span v-if="trainingReadinessWarning" class="mt-1 block font-medium">
          {{ trainingReadinessWarning }}
        </span>
      </div>
    </Alert>

    <Alert v-if="errorMessage" tone="danger" title="Action failed" live="polite">
      <div class="break-all text-xs">
        {{ errorMessage }}
      </div>
    </Alert>
    <Alert v-if="infoMessage" tone="success" title="Status update" live="polite">
      <div class="text-xs">
        {{ infoMessage }}
      </div>
    </Alert>

    <div class="grid gap-2 text-xs md:grid-cols-4">
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          VRAM status
        </div>
        <div class="mt-0.5 font-medium font-mono">
          {{ vramSummary }}
        </div>
      </div>
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          Hooks active (hooksActive)
        </div>
        <div class="mt-0.5 font-medium font-mono">
          {{ hooksSummary }}
        </div>
      </div>
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          Sidecar revision / replay samples
        </div>
        <div class="mt-0.5 font-medium font-mono">
          rev={{ status?.revision.throughSeq ?? 0 }} / replay={{ status?.replayEntryCount ?? 0 }} / trajectories={{ status?.diverseSftTrajectoryCount ?? 0 }}/{{ status?.minDiverseTrajectories ?? config?.continual?.minDiverseTrajectories ?? 5 }}
        </div>
      </div>
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          Preference adapter (pref_l4)
        </div>
        <div class="mt-0.5 font-medium font-mono">
          {{ prefSummary }}
        </div>
      </div>
    </div>

    <div v-if="status?.gpuServer.lastError" class="break-all rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" role="alert">
      GPU server error: {{ status.gpuServer.lastError }}
    </div>

    <div class="flex flex-wrap gap-2">
      <Button
        size="sm"
        :disabled="isBusy || activePath === 'closed-api'"
        :loading="busyAction === 'switch:closed-api'"
        icon="i-solar:cloud-bold-duotone"
        label="Switch to closed-source API"
        @click="handleSwitchPath('closed-api')"
      />
      <Button
        size="sm"
        :disabled="isBusy || activePath === 'open-local'"
        :loading="busyAction === 'switch:open-local'"
        icon="i-solar:cpu-bolt-bold-duotone"
        label="Switch to local GPU"
        @click="handleSwitchPath('open-local')"
      />
      <Button
        size="sm"
        :disabled="isBusy || isGpuRunning"
        :loading="busyAction === 'gpu:start'"
        icon="i-solar:play-bold-duotone"
        label="Start local GPU server"
        @click="handleStartGpu"
      />
      <Button
        size="sm"
        :disabled="isBusy || !isGpuRunning"
        :loading="busyAction === 'gpu:stop'"
        icon="i-solar:stop-bold-duotone"
        label="Stop local GPU server"
        @click="handleStopGpu"
      />
      <Button
        size="sm"
        :disabled="isBusy || !isGpuRunning"
        :loading="busyAction === 'gpu:sleep'"
        icon="i-solar:moon-sleep-bold-duotone"
        label="Sleep now and free VRAM"
        @click="handleSleepGpu"
      />
      <Button
        v-if="ggufLoraPathDraft.trim() || activeGgufLoraName"
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'lora:detach'"
        icon="i-solar:close-circle-bold-duotone"
        label="Detach GGUF LoRA"
        @click="handleDetachGgufLora"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'refresh'"
        icon="i-solar:refresh-bold-duotone"
        label="Refresh status"
        @click="handleRefresh"
      />
    </div>

    <div class="grid gap-3 border-t border-neutral-200/70 pt-3 md:grid-cols-2 dark:border-neutral-800">
      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Closed-source API base URL</span>
        <input
          v-model="baseUrlDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="https://api.openai.com"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Closed-source API model</span>
        <input
          v-model="modelDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="gpt-4o-mini"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="text-neutral-700 font-medium dark:text-neutral-300">Closed-source API key</span>
          <span
            v-if="config?.closedApi.hasApiKey"
            class="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-700 font-medium dark:text-emerald-300"
          >
            Configured
          </span>
          <span
            v-else
            class="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-700 font-medium dark:text-sky-300"
          >
            Reuses the AIRI consciousness model
          </span>
        </div>
        <input
          v-model="apiKeyDraft"
          type="password"
          autocomplete="off"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
          :placeholder="config?.closedApi.hasApiKey ? 'Saved (leave empty to keep the current key; enter a new value to overwrite)' : 'Leave empty to reuse the AIRI consciousness model; enter a separate key to override'"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Replay ratio (replayRatio ≥ 0.5)</span>
        <input
          v-model="replayRatioDraft"
          type="number"
          step="0.05"
          min="0.5"
          max="1"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Min diverse trajectories (minDiverseTrajectories ≥ 1)</span>
        <input
          v-model="minDiverseTrajectoriesDraft"
          type="number"
          step="1"
          min="1"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Inference backend (inferenceBackend)</span>
        <select
          v-model="inferenceBackendDraft"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
          <option value="llama-gguf">
            llama.cpp GGUF Q4_K_M (recommended for low VRAM)
          </option>
          <option value="pytorch-bf16">
            PyTorch BF16 (training / research baseline)
          </option>
        </select>
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Hardware tier policy (hardwareMode)</span>
        <select
          v-model="hardwareModeDraft"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
          <option value="consumer-auto">
            consumer-auto (auto tiering / allows low-VRAM layering)
          </option>
          <option value="strict-gpu">
            strict-gpu (strict CUDA only, no CPU)
          </option>
        </select>
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">llama-server path (llamaServerBin)</span>
        <input
          v-model="llamaServerBinDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="tools/llama.cpp/llama-server.exe"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Idle auto-sleep (minutes, 0 = disabled)</span>
        <input
          v-model="idleSleepMinutesDraft"
          type="number"
          step="1"
          min="0"
          max="120"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">GGUF model path (ggufModelPath)</span>
        <input
          v-model="ggufModelPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="models-gguf/qwen2.5-3b-l4-t4-q4_k_m.gguf"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">GGUF LoRA path (ggufLoraPath)</span>
        <input
          v-model="ggufLoraPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="Optional: adapter.gguf"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs md:col-span-2">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Python executable path (pythonExe)</span>
        <input
          v-model="pythonExeDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="python or C:\\path\\to\\.venv\\Scripts\\python.exe"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs md:col-span-2">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Local GPU server script path (serverScript)</span>
        <input
          v-model="serverScriptDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="services/open-model-inference/server.py"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Model profile ID (modelProfileId)</span>
        <input
          v-model="modelProfileIdDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="qwen2.5-3b-l4-merged"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Local model path (modelPath)</span>
        <input
          v-model="modelPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="exported_l4_t4_model"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Preference adapter weights (prefAdapterPath)</span>
        <input
          v-model="prefAdapterPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="pref_l4/delta.safetensors"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Preference adapter manifest (prefManifestPath)</span>
        <input
          v-model="prefManifestPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="pref_l4/manifest.json"
        >
      </label>

      <div class="flex flex-wrap gap-4 text-xs md:col-span-2">
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="useLocalMainChatBrainDraft" type="checkbox">
          <span>Use local 3B as the chat main brain (useLocalMainChatBrain)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="freeToolCallingModeDraft" type="checkbox">
          <span>Free tool calling (freeToolCallingMode)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="personalStyleAdapterEnabledDraft" type="checkbox">
          <span>Personal style adapter (personalStyleAdapterEnabled)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="externalDelegationEnabledDraft" type="checkbox">
          <span>Single-shot redacted external delegation (externalDelegationEnabled)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="compactLocalContextDraft" type="checkbox">
          <span>Compact local context with on-demand tools (compactLocalContext)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="zeroVramRuleCompactorDraft" type="checkbox">
          <span>Zero-VRAM rule compaction (zeroVramRuleCompactor)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="live2dCooperativePauseDraft" type="checkbox">
          <span>Live2D cooperative VRAM downclock (live2dCooperativePause)</span>
        </label>
      </div>
    </div>

    <div v-if="isL4MergedProfile" class="text-xs text-amber-700 dark:text-amber-300">
      The current `qwen2.5-3b-l4-merged` profile will run rank-8 (Attention + MLP) Continual LoRA updates with 5-gate verification and will not damage the base merged weights.
    </div>

    <div class="flex flex-wrap gap-2">
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'config:save'"
        icon="i-solar:diskette-bold-duotone"
        label="Save dual-path configuration"
        @click="handleSaveConfig"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'pref:revoke'"
        icon="i-solar:rewind-back-bold-duotone"
        label="Revoke personal preferences (Revoke pref_l4)"
        @click="handleRevokePreference"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'continual:update'"
        icon="i-solar:shield-check-bold-duotone"
        label="Trigger continual learning update (Continual LoRA / LoReFT)"
        @click="handleRunContinualUpdate"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'continual:export'"
        icon="i-solar:export-bold-duotone"
        label="Export portable experience bundle"
        @click="handleExportBundle"
      />
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800" data-testid="persona-control-vector-section">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          Orthogonal persona control vector (Persona Control Vector)
        </div>
        <Button
          size="sm"
          :disabled="isBusy"
          :loading="busyAction === 'persona:compile'"
          icon="i-solar:magic-stick-3-bold-duotone"
          label="Compile and enable the orthogonal persona vector for the current base"
          @click="handleCompilePersonaVector"
        />
      </div>
      <div class="grid gap-2 md:grid-cols-4">
        <label class="inline-flex cursor-pointer items-center gap-2 md:col-span-4">
          <input v-model="personaControlVectorEnabledDraft" type="checkbox">
          <span>Enable the orthogonal persona control vector (stacked with the GGUF LoRA; fact directions removed via Gram-Schmidt orthogonalization)</span>
        </label>
        <label class="flex flex-col gap-1 md:col-span-2">
          <span class="text-neutral-600 dark:text-neutral-400">Control vector GGUF path</span>
          <input
            v-model="ggufControlVectorPathDraft"
            type="text"
            class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-xs font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
            placeholder="persona-vectors/model-persona.gguf"
          >
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-neutral-600 dark:text-neutral-400">Strength (scale)</span>
          <input
            v-model="ggufControlVectorScaleDraft"
            type="number"
            step="0.05"
            min="0.05"
            max="4"
            class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-xs font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
            placeholder="auto"
          >
        </label>
        <div class="grid grid-cols-2 gap-2">
          <label class="flex flex-col gap-1">
            <span class="text-neutral-600 dark:text-neutral-400">Start layer</span>
            <input
              v-model="ggufControlVectorLayerStartDraft"
              type="number"
              min="1"
              class="w-full border border-neutral-300 rounded-lg bg-transparent px-2 py-1.5 text-xs font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
              placeholder="auto"
            >
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-neutral-600 dark:text-neutral-400">End layer</span>
            <input
              v-model="ggufControlVectorLayerEndDraft"
              type="number"
              min="1"
              class="w-full border border-neutral-300 rounded-lg bg-transparent px-2 py-1.5 text-xs font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
              placeholder="auto"
            >
          </label>
        </div>
      </div>
      <Alert
        v-if="personaCompileResult"
        :tone="personaCompileResult.ok ? 'success' : 'danger'"
        :title="`Orthogonal persona vector compilation: ${personaCompileResult.ok ? 'succeeded' : 'failed'}`"
        live="polite"
      >
        <div class="flex flex-col gap-1 break-all text-xs font-mono">
          <div v-if="personaCompileResult.error">
            error: {{ personaCompileResult.error }}
          </div>
          <div v-if="personaCompileResult.ggufPath">
            gguf: {{ personaCompileResult.ggufPath }}
          </div>
          <div v-if="personaCompileResult.recommendedScale !== undefined">
            scale={{ personaCompileResult.recommendedScale }} | layers={{ personaCompileResult.recommendedLayerRange?.join('-') ?? '-' }} | max|cos|={{ personaCompileResult.maxAbsCosAfter?.toExponential(2) ?? '-' }} | peakVram={{ personaCompileResult.peakVramMb ?? '-' }} MiB
          </div>
        </div>
      </Alert>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800" data-testid="weekly-autonomy-curve-section">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          Weekly Autonomy Curve
          <span v-if="status?.currentWeekId" class="ml-1 text-neutral-500 font-mono">
            Current week {{ status.currentWeekId }}
          </span>
        </div>
      </div>
      <div v-if="weeklyAutonomyCurve.length > 0" class="overflow-x-auto border border-neutral-200 rounded-lg dark:border-neutral-800">
        <table class="w-full text-left text-[11px]">
          <thead class="bg-neutral-100/70 text-neutral-600 dark:bg-neutral-900/60 dark:text-neutral-400">
            <tr>
              <th class="px-2.5 py-1.5 font-medium">
                Week
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                Tasks
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                Local independent autonomy
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                End-to-end success
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                Strong-model delegation
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                User corrections
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                Persona vector share
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                Active LoRAs
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="point in weeklyAutonomyCurve" :key="point.weekId" class="border-t border-neutral-200/70 font-mono dark:border-neutral-800">
              <td class="px-2.5 py-1.5">
                {{ point.weekId }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ point.totalEpisodes }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ formatPercent(point.independentAutonomyRate) }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ formatPercent(point.endToEndSuccessRate) }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ formatPercent(point.delegationRate) }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ formatPercent(point.userCorrectionRate) }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ formatPercent(point.personaVectorRate) }}
              </td>
              <td class="px-2.5 py-1.5">
                {{ point.activeAdapters.join(', ') || 'base' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="text-neutral-500 dark:text-neutral-400">
        No weekly autonomy records yet. Normal chat and tool usage aggregates automatically by ISO calendar week.
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          Last Delegation Audit
        </div>
        <Button
          size="sm"
          :disabled="isBusy"
          :loading="busyAction === 'delegation:test'"
          icon="i-solar:shield-keyhole-bold-duotone"
          label="Test redacted external delegation"
          @click="handleTestDelegation"
        />
      </div>
      <div v-if="lastDelegation" class="grid gap-1 border border-neutral-200 rounded-lg px-3 py-2 font-mono dark:border-neutral-800">
        <div>timestamp: {{ lastDelegation.timestamp }}</div>
        <div>source={{ lastDelegation.source ?? '-' }} | provider={{ lastDelegation.providerId ?? '-' }} | model={{ lastDelegation.model ?? '-' }}</div>
        <div>accepted: {{ lastDelegation.accepted }} | reason: {{ lastDelegation.reason ?? '-' }} | redactedFieldCount: {{ lastDelegation.redactedFieldCount }}</div>
        <div class="break-all">
          advicePreview: {{ lastDelegation.advicePreview ?? '-' }}
        </div>
      </div>
      <div v-else class="text-neutral-500 dark:text-neutral-400">
        No external delegation records yet.
      </div>
      <div v-if="delegationTestResult" class="text-neutral-500 font-mono dark:text-neutral-400">
        Last test: ok={{ delegationTestResult.ok }} | accepted={{ delegationTestResult.accepted ?? false }} | redactedFieldCount={{ delegationTestResult.redactedFieldCount ?? 0 }}
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800">
      <div class="text-neutral-700 font-medium dark:text-neutral-300">
        Structured task state preview (Structured Task State)
      </div>
      <div v-if="taskState" class="flex flex-col gap-1.5 border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div><span class="font-medium">Goal: </span>{{ taskState.goal ?? '(not set)' }}</div>
        <div>
          <span class="font-medium">userCorrections ({{ taskState.userCorrections.length }}): </span>
          <span v-if="taskState.userCorrections.length === 0" class="text-neutral-500">None</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.userCorrections" :key="item.id">
              {{ item.text }}
            </li>
          </ul>
        </div>
        <div>
          <span class="font-medium">completedFindings ({{ taskState.completedFindings.length }}): </span>
          <span v-if="taskState.completedFindings.length === 0" class="text-neutral-500">None</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.completedFindings" :key="item.id">
              [{{ item.verified ? 'verified' : 'observed' }}] {{ item.tool }}: {{ item.summary }}
            </li>
          </ul>
        </div>
        <div>
          <span class="font-medium">failedAttempts ({{ taskState.failedAttempts.length }}): </span>
          <span v-if="taskState.failedAttempts.length === 0" class="text-neutral-500">None</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.failedAttempts" :key="item.id">
              {{ item.tool }} ({{ item.reasonCode }}): {{ item.errorSummary }}
            </li>
          </ul>
        </div>
        <div>
          <span class="font-medium">pendingObligations ({{ taskState.pendingObligations.length }}): </span>
          <span v-if="taskState.pendingObligations.length === 0" class="text-neutral-500">None</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.pendingObligations" :key="item.id">
              [{{ item.status }}] {{ item.kind }}: {{ item.description }}
            </li>
          </ul>
        </div>
      </div>
      <div v-else class="text-neutral-500 dark:text-neutral-400">
        No structured task state yet.
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          Portable collaboration preferences (Portable Preferences)
          <span v-if="userPreferences" class="ml-1 text-neutral-500 font-mono">
            rev={{ userPreferences.revision }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button
            size="sm"
            :disabled="isBusy"
            :loading="busyAction === 'pref:save'"
            icon="i-solar:diskette-bold-duotone"
            label="Save collaboration preferences"
            @click="handleSaveUserPreferences"
          />
          <Button
            size="sm"
            :disabled="isBusy"
            :loading="busyAction === 'pref:revoke'"
            icon="i-solar:rewind-back-bold-duotone"
            label="Revoke preferences"
            @click="handleRevokePreference"
          />
        </div>
      </div>
      <div class="flex flex-wrap gap-4">
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="prefDirectnessDraft" type="checkbox">
          <span>Direct expression (directness)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="prefAvoidDefensiveDraft" type="checkbox">
          <span>Avoid defensive wording (avoidDefensiveLanguage)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="prefProactiveExecutionDraft" type="checkbox">
          <span>Proactive execution (proactiveExecution)</span>
        </label>
      </div>
      <label class="flex flex-col gap-1">
        <span class="text-neutral-600 dark:text-neutral-400">Custom preference rules (customRules, one per line; only affects wording style, does not override evidence or gates)</span>
        <textarea
          v-model="prefCustomRulesDraft"
          rows="3"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-xs outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="e.g. Prefer comparing options in a table of pros and cons."
        />
      </label>
    </div>

    <Alert
      v-if="exportBundleResult"
      :tone="exportBundleResult.ok ? 'success' : 'danger'"
      :title="`Experience bundle export: ${exportBundleResult.ok ? 'succeeded' : 'failed'}`"
      live="polite"
    >
      <div class="flex flex-col gap-1 break-all text-xs font-mono">
        <div v-if="exportBundleResult.error">
          error: {{ exportBundleResult.error }}
        </div>
        <div v-if="exportBundleResult.bundlePath">
          bundlePath: {{ exportBundleResult.bundlePath }}
        </div>
        <div v-if="exportBundleResult.manifestPath">
          manifestPath: {{ exportBundleResult.manifestPath }}
        </div>
        <div>
          recordCount={{ exportBundleResult.recordCount ?? 0 }}
        </div>
      </div>
    </Alert>

    <Alert
      v-if="continualResult"
      :tone="continualResult.ok && continualResult.gatePassed ? 'success' : 'danger'"
      :title="`Continual gate result: ${continualResult.gatePassed ? 'gatePassed = true' : 'gatePassed = false'}`"
      live="polite"
    >
      <div class="flex flex-col gap-1 text-xs">
        <div v-if="continualResult.error" class="break-all">
          error: {{ continualResult.error }}
        </div>
        <div v-if="continualResult.reasons?.length">
          reasons: {{ continualResult.reasons.join('; ') }}
        </div>
        <div class="font-mono opacity-80">
          replayRatio={{ continualResult.replayRatio ?? '-' }} | replayCount={{ continualResult.replayCount ?? '-' }} | currentCount={{ continualResult.currentCount ?? '-' }}
        </div>
      </div>
    </Alert>
  </SettingsCard>
</template>
