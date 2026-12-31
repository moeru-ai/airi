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
    rule: '直接陈述结论与行动，减少寒暄与冗余铺垫。',
  },
  avoidDefensiveLanguage: {
    id: 'pref:avoid_defensive_language',
    category: 'style' as const,
    rule: '避免防御性措辞、过度道歉或推诿，直接说明事实与下一步。',
  },
  proactiveExecution: {
    id: 'pref:proactive_execution',
    category: 'workflow' as const,
    rule: '在明确范围内主动推进观察、核验与低风险步骤，无需反复请示。',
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
  running: '运行中',
  starting: '启动中',
  sleeping: '已休眠 (0 MiB)',
  error: '异常',
  stopped: '已停止',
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
  return scale !== undefined ? `人格向量：scale=${scale}` : '人格向量：已挂载'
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
  return `已分配 ${allocated} / 可用 ${free}`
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
  const modelNote = readiness.modelWeightsMb ? `（模型权重约 ${readiness.modelWeightsMb} MiB）` : ''
  if (readiness.blockReason === 'insufficient_total_vram')
    return `当前显卡总显存（${readiness.vramTotalMb ?? '-'} MiB）不足以在 BF16 下训练该模型${modelNote}，动态估算需 ${readiness.requiredFreeVramMb} MiB。`
  if (readiness.blockReason === 'gpu_busy')
    return `当前 GPU 计算负载偏高（${readiness.gpuUtilizationPct ?? '-'}% ≥ ${readiness.maxGpuUtilPct}%），若正在运行游戏或渲染任务，建议空闲后再触发。`
  return `当前估算可用显存偏低（休眠推理服务后约 ${readiness.estimatedFreeAfterSleepMb ?? '-'} / ${readiness.requiredFreeVramMb} MiB${modelNote}），若正在运行游戏或其他高显存应用，建议关闭后再触发。`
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
  const loaded = pref.loaded ? '已加载' : '未加载'
  const veto = pref.vetoApproved === false ? ' / 否决(vetoed)' : (pref.vetoApproved === true ? ' / 已批准' : '')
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
    errorMessage.value = errorMessageFrom(error) ?? '未知错误'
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
    infoMessage.value = path === 'closed-api' ? '已切换到闭源 API 路径' : '已切换到本地 GPU 路径'
  })
}

async function handleStartGpu() {
  await runAction('gpu:start', async () => {
    const gpuServer = await invokeStartGpuServer()
    if (status.value)
      status.value = { ...status.value, gpuServer }
    else
      status.value = await invokeGetStatus()
    infoMessage.value = '本地 GPU 推理服务已启动'
  })
}

async function handleStopGpu() {
  await runAction('gpu:stop', async () => {
    const gpuServer = await invokeStopGpuServer()
    if (status.value)
      status.value = { ...status.value, gpuServer }
    else
      status.value = await invokeGetStatus()
    infoMessage.value = '本地 GPU 推理服务已停止'
  })
}

async function handleSleepGpu() {
  await runAction('gpu:sleep', async () => {
    const gpuServer = await invokeSleepGpuServer()
    if (status.value)
      status.value = { ...status.value, gpuServer }
    else
      status.value = await invokeGetStatus()
    infoMessage.value = '本地推理服务已休眠并释放显存 (0 MiB)'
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
    infoMessage.value = '双路径配置已保存'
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
      ? '已卸载 GGUF LoRA 并重启本地推理服务'
      : '已清除 GGUF LoRA 配置'
  })
}

async function handleRevokePreference() {
  await runAction('pref:revoke', async () => {
    const res = await invokeRevokePreference({ reason: 'user_settings_revoke' })
    await refreshAll()
    if (res.ok)
      infoMessage.value = `已撤销个人偏好适配器（rev=${res.preferenceRevision}）`
    else
      errorMessage.value = res.error ?? '撤销个人偏好适配器失败'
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
    infoMessage.value = `已保存可迁移协作偏好（rev=${saved.revision}）`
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
      infoMessage.value = `脱敏外援测试完成（redactedFieldCount=${res.redactedFieldCount ?? 0}）`
    else
      errorMessage.value = res.error ?? res.reason ?? '脱敏外援测试未通过'
  })
}

async function handleExportBundle() {
  await runAction('continual:export', async () => {
    const res = await invokeExportBundle(undefined)
    exportBundleResult.value = res
    if (res.ok)
      infoMessage.value = `已导出可迁移经验包（records=${res.recordCount ?? 0}）`
    else
      errorMessage.value = res.error ?? '导出可迁移经验包失败'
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
      infoMessage.value = `正交人格向量编译并启用成功（scale=${res.recommendedScale ?? '-'}，max|cos|=${res.maxAbsCosAfter?.toExponential(2) ?? '-'}）`
    else
      errorMessage.value = res.error ?? '编译正交人格向量失败'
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
      infoMessage.value = result.gatePassed ? '增量持续学习（LoRA / LoReFT）5 门禁更新已通过' : '增量持续学习更新已完成（未通过门禁）'
    else
      errorMessage.value = result.error ?? '增量持续学习更新失败'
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
          双路径 Computer Use 运行时
        </h3>
        <p class="text-xs text-neutral-500 dark:text-neutral-400">
          在闭源 API 与本地 CUDA GPU 独立 L4 BF16（可选可撤销 `pref_l4` 个人风格适配器）之间热切换，保留未决操作锁与认知侧车状态。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span class="rounded-full bg-primary-500/15 px-2.5 py-0.5 text-primary-700 font-medium dark:text-primary-300">
          当前路径：{{ activePath === 'closed-api' ? '闭源 API (closed-api)' : '本地 GPU (open-local)' }}
        </span>
        <span
          v-if="hardwareTierBadge"
          data-testid="hardware-tier-badge"
          class="rounded-full bg-indigo-500/15 px-2.5 py-0.5 text-indigo-700 font-medium dark:text-indigo-300"
        >
          档位：{{ hardwareTierBadge }}
        </span>
        <span
          v-if="isLocalMainChatRouted"
          data-testid="local-main-chat-badge"
          class="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-emerald-700 font-medium dark:text-emerald-300"
        >
          主聊天已路由到本地 RTX 4070 Ti
        </span>
        <span
          class="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium"
          :class="GPU_BADGE_CLASSES[gpuState]"
        >
          <span class="size-1.5 rounded-full bg-current opacity-80" />
          GPU：{{ GPU_STATE_LABELS[gpuState] }}
        </span>
        <span
          v-if="activeGgufLoraName"
          class="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-amber-700 font-medium font-mono dark:text-amber-300"
          :title="status?.gpuServer?.activeGgufLoraPath"
        >
          LoRA：{{ activeGgufLoraName }}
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

    <Alert v-if="missingOnboardingFields.length > 0" tone="warning" title="本地 GPU 启动配置待补全" live="polite">
      <div class="text-xs">
        尚未配置 {{ missingOnboardingFields.join('、') }}。若需使用本地 3B 推理或离线主大脑，请填写 Python 可执行文件路径与本地模型权重目录后保存。
      </div>
    </Alert>

    <Alert
      v-if="isContinualReady && !continualResult?.gatePassed && !isBusy"
      :tone="isTrainingBlockedByGpu ? 'warning' : 'info'"
      title="已攒够经验，可手动升级本地模型"
      data-testid="continual-ready-hint"
      live="polite"
    >
      <div class="text-xs">
        已积累 {{ diverseTrajectoryCount }}/{{ minDiverseTarget }} 条多样核验轨迹。系统不会在后台偷偷占卡，空闲时点击下方「触发增量持续学习更新」即可训练并自动热挂（约需 3–4 分钟，训前动态校验显存 ≥ {{ trainingReadiness?.requiredFreeVramMb ?? '-' }} MiB<span v-if="trainingReadiness?.modelWeightsMb">，模型权重约 {{ trainingReadiness.modelWeightsMb }} MiB</span>）。
        <span v-if="trainingReadinessWarning" class="mt-1 block font-medium">
          {{ trainingReadinessWarning }}
        </span>
      </div>
    </Alert>

    <Alert v-if="errorMessage" tone="danger" title="操作失败" live="polite">
      <div class="break-all text-xs">
        {{ errorMessage }}
      </div>
    </Alert>
    <Alert v-if="infoMessage" tone="success" title="状态提示" live="polite">
      <div class="text-xs">
        {{ infoMessage }}
      </div>
    </Alert>

    <div class="grid gap-2 text-xs md:grid-cols-4">
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          显存状态 (VRAM)
        </div>
        <div class="mt-0.5 font-medium font-mono">
          {{ vramSummary }}
        </div>
      </div>
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          Hooks 激活数 (hooksActive)
        </div>
        <div class="mt-0.5 font-medium font-mono">
          {{ hooksSummary }}
        </div>
      </div>
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          侧车修订 / 回放样本
        </div>
        <div class="mt-0.5 font-medium font-mono">
          rev={{ status?.revision.throughSeq ?? 0 }} / replay={{ status?.replayEntryCount ?? 0 }} / 轨迹={{ status?.diverseSftTrajectoryCount ?? 0 }}/{{ status?.minDiverseTrajectories ?? config?.continual?.minDiverseTrajectories ?? 5 }}
        </div>
      </div>
      <div class="border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div class="text-neutral-500 dark:text-neutral-400">
          偏好适配器 (pref_l4)
        </div>
        <div class="mt-0.5 font-medium font-mono">
          {{ prefSummary }}
        </div>
      </div>
    </div>

    <div v-if="status?.gpuServer.lastError" class="break-all rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300" role="alert">
      GPU 服务错误：{{ status.gpuServer.lastError }}
    </div>

    <div class="flex flex-wrap gap-2">
      <Button
        size="sm"
        :disabled="isBusy || activePath === 'closed-api'"
        :loading="busyAction === 'switch:closed-api'"
        icon="i-solar:cloud-bold-duotone"
        label="切换到闭源 API"
        @click="handleSwitchPath('closed-api')"
      />
      <Button
        size="sm"
        :disabled="isBusy || activePath === 'open-local'"
        :loading="busyAction === 'switch:open-local'"
        icon="i-solar:cpu-bolt-bold-duotone"
        label="切换到本地 GPU"
        @click="handleSwitchPath('open-local')"
      />
      <Button
        size="sm"
        :disabled="isBusy || isGpuRunning"
        :loading="busyAction === 'gpu:start'"
        icon="i-solar:play-bold-duotone"
        label="启动本地 GPU 服务"
        @click="handleStartGpu"
      />
      <Button
        size="sm"
        :disabled="isBusy || !isGpuRunning"
        :loading="busyAction === 'gpu:stop'"
        icon="i-solar:stop-bold-duotone"
        label="停止本地 GPU 服务"
        @click="handleStopGpu"
      />
      <Button
        size="sm"
        :disabled="isBusy || !isGpuRunning"
        :loading="busyAction === 'gpu:sleep'"
        icon="i-solar:moon-sleep-bold-duotone"
        label="立即休眠释放显存"
        @click="handleSleepGpu"
      />
      <Button
        v-if="ggufLoraPathDraft.trim() || activeGgufLoraName"
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'lora:detach'"
        icon="i-solar:close-circle-bold-duotone"
        label="卸载 GGUF LoRA"
        @click="handleDetachGgufLora"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'refresh'"
        icon="i-solar:refresh-bold-duotone"
        label="刷新状态"
        @click="handleRefresh"
      />
    </div>

    <div class="grid gap-3 border-t border-neutral-200/70 pt-3 md:grid-cols-2 dark:border-neutral-800">
      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">闭源 API Base URL</span>
        <input
          v-model="baseUrlDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="https://api.openai.com"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">闭源 API 模型 (Model)</span>
        <input
          v-model="modelDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="gpt-4o-mini"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <div class="flex items-center justify-between gap-2">
          <span class="text-neutral-700 font-medium dark:text-neutral-300">闭源 API Key</span>
          <span
            v-if="config?.closedApi.hasApiKey"
            class="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-700 font-medium dark:text-emerald-300"
          >
            已配置
          </span>
          <span
            v-else
            class="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-700 font-medium dark:text-sky-300"
          >
            自动复用 AIRI 意识模型
          </span>
        </div>
        <input
          v-model="apiKeyDraft"
          type="password"
          autocomplete="off"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
          :placeholder="config?.closedApi.hasApiKey ? '已保存（留空保留原密钥，输入新值覆盖）' : '留空则自动复用 AIRI 意识模型；输入独立 Key 可覆盖'"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">回放比例 (replayRatio ≥ 0.5)</span>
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
        <span class="text-neutral-700 font-medium dark:text-neutral-300">最少多样轨迹数 (minDiverseTrajectories ≥ 1)</span>
        <input
          v-model="minDiverseTrajectoriesDraft"
          type="number"
          step="1"
          min="1"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">推理后端 (inferenceBackend)</span>
        <select
          v-model="inferenceBackendDraft"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
          <option value="llama-gguf">
            llama.cpp GGUF Q4_K_M（推荐低显存）
          </option>
          <option value="pytorch-bf16">
            PyTorch BF16（训练 / 科研对照）
          </option>
        </select>
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">硬件档位策略 (hardwareMode)</span>
        <select
          v-model="hardwareModeDraft"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm outline-none dark:border-neutral-700 focus:border-primary-500"
        >
          <option value="consumer-auto">
            consumer-auto（自动分档 / 允许低显存分层）
          </option>
          <option value="strict-gpu">
            strict-gpu（严格纯 CUDA，禁止 CPU）
          </option>
        </select>
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">llama-server 路径 (llamaServerBin)</span>
        <input
          v-model="llamaServerBinDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="tools/llama.cpp/llama-server.exe"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">空闲自动休眠 (分钟，0=禁用)</span>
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
        <span class="text-neutral-700 font-medium dark:text-neutral-300">GGUF 模型路径 (ggufModelPath)</span>
        <input
          v-model="ggufModelPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="models-gguf/qwen2.5-3b-l4-t4-q4_k_m.gguf"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">GGUF LoRA 路径 (ggufLoraPath)</span>
        <input
          v-model="ggufLoraPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="可选：adapter.gguf"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs md:col-span-2">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">Python 可执行路径 (pythonExe)</span>
        <input
          v-model="pythonExeDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="python 或 C:\\path\\to\\.venv\\Scripts\\python.exe"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs md:col-span-2">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">本地 GPU 服务脚本路径 (serverScript)</span>
        <input
          v-model="serverScriptDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="services/open-model-inference/server.py"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">模型配置 Profile (modelProfileId)</span>
        <input
          v-model="modelProfileIdDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="qwen2.5-3b-l4-merged"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">本地模型路径 (modelPath)</span>
        <input
          v-model="modelPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="exported_l4_t4_model"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">偏好适配器权重 (prefAdapterPath)</span>
        <input
          v-model="prefAdapterPathDraft"
          type="text"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-sm font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="pref_l4/delta.safetensors"
        >
      </label>

      <label class="flex flex-col gap-1 text-xs">
        <span class="text-neutral-700 font-medium dark:text-neutral-300">偏好适配器清单 (prefManifestPath)</span>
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
          <span>将本地 3B 设为聊天主大脑 (useLocalMainChatBrain)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="freeToolCallingModeDraft" type="checkbox">
          <span>自由工具调用 (freeToolCallingMode)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="personalStyleAdapterEnabledDraft" type="checkbox">
          <span>个人风格适配器 (personalStyleAdapterEnabled)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="externalDelegationEnabledDraft" type="checkbox">
          <span>单次脱敏外援委托 (externalDelegationEnabled)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="compactLocalContextDraft" type="checkbox">
          <span>本地精简上下文与按需工具 (compactLocalContext)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="zeroVramRuleCompactorDraft" type="checkbox">
          <span>零显存规则压缩 (zeroVramRuleCompactor)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="live2dCooperativePauseDraft" type="checkbox">
          <span>Live2D 显存协同降频 (live2dCooperativePause)</span>
        </label>
      </div>
    </div>

    <div v-if="isL4MergedProfile" class="text-xs text-amber-700 dark:text-amber-300">
      当前 `qwen2.5-3b-l4-merged` 将运行 rank-8 (Attention + MLP) 增量持续 LoRA（Continual LoRA）更新并执行 5 门禁校验，不会破坏基础合并权重。
    </div>

    <div class="flex flex-wrap gap-2">
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'config:save'"
        icon="i-solar:diskette-bold-duotone"
        label="保存双路径配置"
        @click="handleSaveConfig"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'pref:revoke'"
        icon="i-solar:rewind-back-bold-duotone"
        label="一键撤销个人偏好 (Revoke pref_l4)"
        @click="handleRevokePreference"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'continual:update'"
        icon="i-solar:shield-check-bold-duotone"
        label="触发增量持续学习更新 (Continual LoRA / LoReFT)"
        @click="handleRunContinualUpdate"
      />
      <Button
        size="sm"
        :disabled="isBusy"
        :loading="busyAction === 'continual:export'"
        icon="i-solar:export-bold-duotone"
        label="导出可迁移经验包"
        @click="handleExportBundle"
      />
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800" data-testid="persona-control-vector-section">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          正交人格控制向量 (Persona Control Vector)
        </div>
        <Button
          size="sm"
          :disabled="isBusy"
          :loading="busyAction === 'persona:compile'"
          icon="i-solar:magic-stick-3-bold-duotone"
          label="编译并启用当前底座正交人格向量"
          @click="handleCompilePersonaVector"
        />
      </div>
      <div class="grid gap-2 md:grid-cols-4">
        <label class="inline-flex cursor-pointer items-center gap-2 md:col-span-4">
          <input v-model="personaControlVectorEnabledDraft" type="checkbox">
          <span>启用正交人格控制向量（与 GGUF LoRA 叠加挂载，事实方向已通过 Gram-Schmidt 正交剥离）</span>
        </label>
        <label class="flex flex-col gap-1 md:col-span-2">
          <span class="text-neutral-600 dark:text-neutral-400">控制向量 GGUF 路径</span>
          <input
            v-model="ggufControlVectorPathDraft"
            type="text"
            class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-xs font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
            placeholder="persona-vectors/model-persona.gguf"
          >
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-neutral-600 dark:text-neutral-400">强度 (scale)</span>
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
            <span class="text-neutral-600 dark:text-neutral-400">起始层</span>
            <input
              v-model="ggufControlVectorLayerStartDraft"
              type="number"
              min="1"
              class="w-full border border-neutral-300 rounded-lg bg-transparent px-2 py-1.5 text-xs font-mono outline-none dark:border-neutral-700 focus:border-primary-500"
              placeholder="auto"
            >
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-neutral-600 dark:text-neutral-400">结束层</span>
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
        :title="`正交人格向量编译：${personaCompileResult.ok ? '成功' : '失败'}`"
        live="polite"
      >
        <div class="flex flex-col gap-1 break-all text-xs font-mono">
          <div v-if="personaCompileResult.error">
            error：{{ personaCompileResult.error }}
          </div>
          <div v-if="personaCompileResult.ggufPath">
            gguf：{{ personaCompileResult.ggufPath }}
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
          每周自主率演进曲线 (Weekly Autonomy Curve)
          <span v-if="status?.currentWeekId" class="ml-1 text-neutral-500 font-mono">
            当前周 {{ status.currentWeekId }}
          </span>
        </div>
      </div>
      <div v-if="weeklyAutonomyCurve.length > 0" class="overflow-x-auto border border-neutral-200 rounded-lg dark:border-neutral-800">
        <table class="w-full text-left text-[11px]">
          <thead class="bg-neutral-100/70 text-neutral-600 dark:bg-neutral-900/60 dark:text-neutral-400">
            <tr>
              <th class="px-2.5 py-1.5 font-medium">
                周次
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                任务数
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                本地独立自主率
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                端到端成功率
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                求助强模型
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                用户更正
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                人格向量占比
              </th>
              <th class="px-2.5 py-1.5 font-medium">
                活跃 LoRA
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
        暂无周度自主率记录。正常使用对话与工具后将按 ISO 自然周自动聚合。
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          最近外援委托审计 (Last Delegation Audit)
        </div>
        <Button
          size="sm"
          :disabled="isBusy"
          :loading="busyAction === 'delegation:test'"
          icon="i-solar:shield-keyhole-bold-duotone"
          label="测试脱敏外援求助"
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
        暂无外援委托记录。
      </div>
      <div v-if="delegationTestResult" class="text-neutral-500 font-mono dark:text-neutral-400">
        最近测试：ok={{ delegationTestResult.ok }} | accepted={{ delegationTestResult.accepted ?? false }} | redactedFieldCount={{ delegationTestResult.redactedFieldCount ?? 0 }}
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800">
      <div class="text-neutral-700 font-medium dark:text-neutral-300">
        结构化任务状态预览 (Structured Task State)
      </div>
      <div v-if="taskState" class="flex flex-col gap-1.5 border border-neutral-200 rounded-lg px-3 py-2 dark:border-neutral-800">
        <div><span class="font-medium">goal：</span>{{ taskState.goal ?? '（未设定）' }}</div>
        <div>
          <span class="font-medium">userCorrections ({{ taskState.userCorrections.length }})：</span>
          <span v-if="taskState.userCorrections.length === 0" class="text-neutral-500">无</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.userCorrections" :key="item.id">
              {{ item.text }}
            </li>
          </ul>
        </div>
        <div>
          <span class="font-medium">completedFindings ({{ taskState.completedFindings.length }})：</span>
          <span v-if="taskState.completedFindings.length === 0" class="text-neutral-500">无</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.completedFindings" :key="item.id">
              [{{ item.verified ? '已核验' : '观察' }}] {{ item.tool }}: {{ item.summary }}
            </li>
          </ul>
        </div>
        <div>
          <span class="font-medium">failedAttempts ({{ taskState.failedAttempts.length }})：</span>
          <span v-if="taskState.failedAttempts.length === 0" class="text-neutral-500">无</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.failedAttempts" :key="item.id">
              {{ item.tool }} ({{ item.reasonCode }}): {{ item.errorSummary }}
            </li>
          </ul>
        </div>
        <div>
          <span class="font-medium">pendingObligations ({{ taskState.pendingObligations.length }})：</span>
          <span v-if="taskState.pendingObligations.length === 0" class="text-neutral-500">无</span>
          <ul v-else class="mt-0.5 list-disc pl-4">
            <li v-for="item in taskState.pendingObligations" :key="item.id">
              [{{ item.status }}] {{ item.kind }}: {{ item.description }}
            </li>
          </ul>
        </div>
      </div>
      <div v-else class="text-neutral-500 dark:text-neutral-400">
        暂无结构化任务状态。
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t border-neutral-200/70 pt-3 text-xs dark:border-neutral-800">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="text-neutral-700 font-medium dark:text-neutral-300">
          可迁移协作偏好 (Portable Preferences)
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
            label="保存协作偏好"
            @click="handleSaveUserPreferences"
          />
          <Button
            size="sm"
            :disabled="isBusy"
            :loading="busyAction === 'pref:revoke'"
            icon="i-solar:rewind-back-bold-duotone"
            label="一键撤销偏好"
            @click="handleRevokePreference"
          />
        </div>
      </div>
      <div class="flex flex-wrap gap-4">
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="prefDirectnessDraft" type="checkbox">
          <span>直接表达 (directness)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="prefAvoidDefensiveDraft" type="checkbox">
          <span>避免防御性措辞 (avoidDefensiveLanguage)</span>
        </label>
        <label class="inline-flex cursor-pointer items-center gap-2">
          <input v-model="prefProactiveExecutionDraft" type="checkbox">
          <span>主动推进执行 (proactiveExecution)</span>
        </label>
      </div>
      <label class="flex flex-col gap-1">
        <span class="text-neutral-600 dark:text-neutral-400">自定义偏好规则 (customRules，每行一条，仅影响表达风格，不覆盖证据与门禁)</span>
        <textarea
          v-model="prefCustomRulesDraft"
          rows="3"
          class="w-full border border-neutral-300 rounded-lg bg-transparent px-3 py-1.5 text-xs outline-none dark:border-neutral-700 focus:border-primary-500"
          placeholder="例如：优先用中文表格对比方案优缺点。"
        />
      </label>
    </div>

    <Alert
      v-if="exportBundleResult"
      :tone="exportBundleResult.ok ? 'success' : 'danger'"
      :title="`经验包导出：${exportBundleResult.ok ? '成功' : '失败'}`"
      live="polite"
    >
      <div class="flex flex-col gap-1 break-all text-xs font-mono">
        <div v-if="exportBundleResult.error">
          error：{{ exportBundleResult.error }}
        </div>
        <div v-if="exportBundleResult.bundlePath">
          bundlePath：{{ exportBundleResult.bundlePath }}
        </div>
        <div v-if="exportBundleResult.manifestPath">
          manifestPath：{{ exportBundleResult.manifestPath }}
        </div>
        <div>
          recordCount={{ exportBundleResult.recordCount ?? 0 }}
        </div>
      </div>
    </Alert>

    <Alert
      v-if="continualResult"
      :tone="continualResult.ok && continualResult.gatePassed ? 'success' : 'danger'"
      :title="`增量门禁结果：${continualResult.gatePassed ? 'gatePassed = true' : 'gatePassed = false'}`"
      live="polite"
    >
      <div class="flex flex-col gap-1 text-xs">
        <div v-if="continualResult.error" class="break-all">
          error：{{ continualResult.error }}
        </div>
        <div v-if="continualResult.reasons?.length">
          reasons：{{ continualResult.reasons.join('；') }}
        </div>
        <div class="font-mono opacity-80">
          replayRatio={{ continualResult.replayRatio ?? '-' }} | replayCount={{ continualResult.replayCount ?? '-' }} | currentCount={{ continualResult.currentCount ?? '-' }}
        </div>
      </div>
    </Alert>
  </SettingsCard>
</template>
