import type { StructuredTaskState, UserPreferenceProfile } from '@proj-airi/computer-use-mcp'
import type { CompletionCheck } from '@proj-airi/core-agent'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'

export type DualPathKind = 'closed-api' | 'open-local'
export type DualPathInferenceBackend = 'llama-gguf' | 'pytorch-bf16'
export type DualPathHardwareMode = 'consumer-auto' | 'strict-gpu'
export type DualPathHardwareTier = 'high' | 'mid' | 'low' | 'cpu'

export interface DualPathHardwareTierSnapshot {
  tier: DualPathHardwareTier
  gpuName?: string
  vramTotalMb: number
  vramFreeMb: number
  gpuUtilizationPct?: number
  wddmReserveMb: number
  recommendedBackend: DualPathInferenceBackend
  recommendedGpuLayers: number
  recommendedCtxSize: number
  recommendedKvCache: 'q8_0' | 'q4_0'
  recommendedIdleSleepMinutes: number
}

export type DualPathTrainingBlockReason = 'insufficient_total_vram' | 'insufficient_free_vram' | 'gpu_busy'

export interface DualPathTrainingReadinessSnapshot {
  modelWeightsMb?: number
  requiredFreeVramMb: number
  estimatedFreeAfterSleepMb?: number
  vramTotalMb?: number
  gpuUtilizationPct?: number
  maxGpuUtilPct: number
  canTrainNow: boolean
  blockReason?: DualPathTrainingBlockReason
}

export interface DualPathGpuActivityPayload {
  busy: boolean
  reason: 'inference' | 'training' | 'idle'
}

export type DualPathCandidateActionKind
  = | 'observe'
    | 'mutate'
    | 'get_receipt'
    | 'report_verified'
    | 'report_unverified'
    | 'clarify'

export type DualPathDispatchState = 'not_sent' | 'sent' | 'unknown'
export type DualPathVerificationOutcome = 'unknown' | 'verified' | 'mismatch' | 'not_attempted'
export type DualPathSidecarHandling
  = | 'pass'
    | 'supplement'
    | 'enforce'
    | 'deterministic_recovery'
    | 'rejected'

export interface DualPathClosedApiConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export interface DualPathOpenLocalConfig {
  pythonExe: string
  pythonPathExtra?: string
  serverScript: string
  modelPath: string
  adapterPath: string
  adapterProfile: string
  modelProfileId: string
  prefAdapterPath: string
  prefManifestPath: string
  minFreeVramMb: number
  inferenceBackend: DualPathInferenceBackend
  hardwareMode: DualPathHardwareMode
  llamaServerBin: string
  ggufModelPath: string
  ggufLoraPath: string
  continualAdapterPath?: string
  ggufControlVectorPath?: string
  ggufControlVectorScale?: number
  ggufControlVectorLayerStart?: number
  ggufControlVectorLayerEnd?: number
  llamaGpuLayers?: number
  llamaCtxSize?: number
  llamaKvCacheType?: 'q8_0' | 'q4_0' | 'f16'
  idleSleepMinutes: number
}

export interface DualPathFeatureFlags {
  replayGateStrict: boolean
  freeToolCallingMode: boolean
  personalStyleAdapterEnabled: boolean
  externalDelegationEnabled: boolean
  useLocalMainChatBrain: boolean
  compactLocalContext: boolean
  zeroVramRuleCompactor: boolean
  live2dCooperativePause: boolean
  personaControlVectorEnabled: boolean
  projectMemoryEnabled?: boolean
}

export interface DualPathContinualConfig {
  replayRatio: number
  autoTriggerThreshold: number
  minDiverseTrajectories: number
}

export interface DualPathConfig {
  activePath: DualPathKind
  closedApi: DualPathClosedApiConfig
  openLocal: DualPathOpenLocalConfig
  continual: DualPathContinualConfig
  features: DualPathFeatureFlags
}

/** Renderer-facing config snapshot with the raw API key stripped. */
export interface DualPathConfigView {
  activePath: DualPathKind
  closedApi: {
    baseUrl: string
    hasApiKey: boolean
    model: string
  }
  openLocal: DualPathOpenLocalConfig
  continual: DualPathContinualConfig
  features: DualPathFeatureFlags
}

export interface DualPathConfigUpdatePayload {
  activePath?: DualPathKind
  closedApi?: {
    baseUrl?: string
    apiKey?: string
    model?: string
  }
  openLocal?: Partial<DualPathOpenLocalConfig>
  continual?: Partial<DualPathContinualConfig>
  features?: Partial<DualPathFeatureFlags>
}

export type DualPathGpuServerState = 'stopped' | 'starting' | 'running' | 'sleeping' | 'error'

export interface DualPathGpuServerStatus {
  state: DualPathGpuServerState
  backend?: DualPathInferenceBackend
  hardwareTier?: DualPathHardwareTier
  gpuLayers?: number
  ctxSize?: number
  kvCacheType?: string
  sleeping?: boolean
  host?: string
  port?: number
  baseUrl?: string
  gpu?: string
  allParamsOnCuda?: boolean
  adapterLoaded?: boolean
  adapterProfile?: string
  activeGgufLoraPath?: string
  activeControlVectorPath?: string
  activeControlVectorScale?: number
  minFreeVramMb: number
  vramAllocatedMb?: number
  vramFreeMb?: number
  vramTotalMb?: number
  hooksActive?: number
  pid?: number | null
  lastError?: string
}

export interface DualPathScopeSnapshot {
  project: string
  session: string
  generation: number
  task: string
}

export interface DualPathRevisionSnapshot {
  intent: number
  evidence: number
  policy: number
  preference: number
  throughSeq: number
}

export interface DualPathPendingOperationSnapshot {
  operationSeq: number
  task: string
  intentSeq: number
  targetId: string
  snapshotId: string
  expectedVersion: number
  executionId?: string
  dispatch: DualPathDispatchState
  outcome: DualPathVerificationOutcome
}

export interface DualPathDelegationAudit {
  timestamp: string
  accepted: boolean
  source?: 'closed-api' | 'airi-consciousness'
  providerId?: string
  model?: string
  reason?: string
  subproblem?: string
  redactedFieldCount: number
  advicePreview?: string
}

export type DualPathEpisodeOutcome
  = | 'independent_local'
    | 'sidecar_recovered'
    | 'delegated_to_a'
    | 'user_corrected'
    | 'failed'

export interface DualPathAutonomyEpisode {
  episodeId: string
  weekId: string
  recordedAt: string
  sessionId: string
  taskId?: string
  outcome: DualPathEpisodeOutcome
  modelId: string
  backend: DualPathInferenceBackend | 'closed-api'
  adapterId: string
  personaVectorActive: boolean
  personaVectorScale?: number
  toolCallCount: number
  delegationCount: number
  correctionCount: number
  verified: boolean
  toolsUsed: string[]
}

export interface DualPathWeeklyAutonomyPoint {
  weekId: string
  totalEpisodes: number
  independentLocalCount: number
  sidecarRecoveredCount: number
  delegatedToACount: number
  userCorrectedCount: number
  failedCount: number
  independentAutonomyRate: number
  endToEndSuccessRate: number
  delegationRate: number
  userCorrectionRate: number
  personaVectorRate: number
  activeAdapters: string[]
}

export interface DualPathCompilePersonaVectorPayload {
  modelPath?: string
  modelId?: string
  modelHint?: string
  gentleGamma?: number
  minFreeVramMb?: number
  maxGpuUtilPct?: number
}

export interface DualPathCompilePersonaVectorResponse {
  ok: boolean
  ggufPath?: string
  metaPath?: string
  modelHint?: string
  recommendedScale?: number
  recommendedLayerRange?: [number, number]
  maxAbsCosAfter?: number
  compileSeconds?: number
  peakVramMb?: number
  attachedAndRestarted?: boolean
  error?: string
  reasons?: string[]
}

export interface DualPathSealedEvalSnapshot {
  snapshotId: string
  recordedAt: string
  adapterId: string
  modelId: string
  holdoutSha256: string
  toolAutonomyRate: number
  antiSycophancyRate: number
  detachedMultiTurnRate: number
  factLockPassRate: number
  generalRetentionRate: number
}

export interface DualPathRuntimeStatus {
  activePath: DualPathKind
  gpuServer: DualPathGpuServerStatus
  hardwareTier?: DualPathHardwareTierSnapshot
  trainingReadiness?: DualPathTrainingReadinessSnapshot
  scope: DualPathScopeSnapshot
  revision: DualPathRevisionSnapshot
  pendingOperation?: DualPathPendingOperationSnapshot
  lastDelegation?: DualPathDelegationAudit
  taskState?: StructuredTaskState
  replayEntryCount: number
  diverseSftTrajectoryCount?: number
  minDiverseTrajectories?: number
  currentWeekId?: string
  weeklyAutonomyCurve?: DualPathWeeklyAutonomyPoint[]
  sealedEvalHistory?: DualPathSealedEvalSnapshot[]
  switchCount: number
  updatedAt: number
}

export interface DualPathSwitchPayload {
  path: DualPathKind
}

export interface DualPathStepCandidate {
  key: string
  actionKind: DualPathCandidateActionKind
  label: string
  targetId?: string
  toolName?: string
  args?: Record<string, unknown>
}

export interface DualPathUserStance {
  claim?: string
  tone?: 'neutral' | 'positive' | 'negative'
  explicitOverride?: boolean
}

export interface DualPathStepPayload {
  requestId?: string
  taskId?: string
  attribution?: import('./computer-use').InvocationAttributionPayload
  systemPrompt: string
  userPrompt: string
  userStance?: DualPathUserStance
  candidates: DualPathStepCandidate[]
}

export interface DualPathStepReceipt {
  executionId?: string
  snapshotId?: string
  dispatch: DualPathDispatchState
  outcome: DualPathVerificationOutcome
  reasonCode: string
  evidence?: Record<string, unknown>
  text: string
}

export interface DualPathStepResponse {
  ok: boolean
  turnSeq?: number
  activePath: DualPathKind
  hostHandling?: DualPathSidecarHandling
  dispatched?: boolean
  dispatchedCandidateKey?: string
  candidateKey?: string
  adapterActive?: boolean
  adapterProfile?: string
  fallbackReason?: string
  receipt?: DualPathStepReceipt
  reason?: string
  error?: string
}

export interface DualPathContinualUpdatePayload {
  replayRatio?: number
  minDiverseTrajectories?: number
  minTrainingFreeVramMb?: number
  maxTrainingGpuUtilPct?: number
  windowId?: string
  adapterProfile?: string
  totalBatchSize?: number
  dryRun?: boolean
  extra?: Record<string, unknown>
}

export interface DualPathContinualUpdateResponse {
  ok: boolean
  gatePassed?: boolean
  reasons?: string[]
  error?: string
  replayRatio?: number
  replayCount?: number
  currentCount?: number
  totalCount?: number
  diverseSftTrajectoryCount?: number
  minDiverseTrajectories?: number
  vramFreeMb?: number
  minTrainingFreeVramMb?: number
  gpuUtilizationPct?: number
  modelWeightsMb?: number
  peftDir?: string
  deltaPath?: string
  warmStartedFrom?: string
  priorWeekCounts?: Record<string, number>
  ggufLoraPath?: string
  ggufLoraSha256?: string
  ggufLoraAttached?: boolean
  ggufConversionError?: string
  details?: Record<string, unknown>
}

export type InventoryCheck = CompletionCheck & {
  outstanding: { index: number, reason: 'unread' | 'changed' | 'unavailable' }[]
}

export interface DualPathRevokePreferencePayload {
  reason?: string
}

export interface DualPathRevokePreferenceResponse {
  ok: boolean
  preferenceRevision: number
  unloaded: boolean
  hooksActive?: number
  error?: string
}

export interface DualPathPrefStatusResponse {
  ok: boolean
  loaded: boolean
  enabledByFlag: boolean
  preferenceRevision: number
  adapterId?: string
  deltaSha256?: string
  baseModelSha256?: string
  activeHooks?: number
  vetoApproved?: boolean
  serverRunning: boolean
  error?: string
}

export interface DualPathDelegateOncePayload {
  requestId?: string
  taskId?: string
  attribution?: import('./computer-use').InvocationAttributionPayload
  systemPrompt: string
  userPrompt: string
  userStance?: DualPathUserStance
  candidates?: DualPathStepCandidate[]
  scope?: string
  allowExternalEgress?: boolean
}

export interface DualPathDelegateOnceResponse {
  ok: boolean
  activePath: DualPathKind
  accepted?: boolean
  source?: 'closed-api' | 'airi-consciousness'
  providerId?: string
  model?: string
  candidateKey?: string
  advice?: Record<string, unknown>
  binding?: Record<string, unknown>
  redactedFieldCount?: number
  reason?: string
  error?: string
}

export interface DualPathConsultConsciousnessPayload {
  systemPrompt: string
  userPrompt: string
  maxTokens?: number
}

export interface DualPathConsultConsciousnessResponse {
  text: string
  providerId: string
  model: string
}

export interface DualPathEnsureLocalChatEndpointResponse {
  enabled: boolean
  activePath: DualPathKind
  backend?: DualPathInferenceBackend
  baseUrl?: string
  modelId?: string
  enablePrefAdapter: boolean
  compactLocalContext?: boolean
  externalDelegationEnabled?: boolean
  contextWindowTokens?: number
  modelMaxOutputTokens?: number
  error?: string
}

export interface DualPathCheckCompletionPayload {
  requestId: string
  attribution: import('./computer-use').InvocationAttributionPayload
}

export interface DualPathGetTaskStatePayload {
  sessionId: string
  userText?: string
  lane?: 'chat' | 'terminal' | 'desktop'
}

export interface DualPathGetTaskStateResponse {
  taskState: StructuredTaskState
  formattedSummary: string
  naturalFactSummary?: string
  preferenceStylePrompt?: string
  libraryPrompt?: string
  projectIndexPrompt?: string
  hasPendingWrite?: boolean
}

export interface DualPathProjectCouplingNote {
  targetId: string
  contract: string
}

export interface DualPathProjectShardIndexEntry {
  id: string
  name: string
  whenToUse: string
  role: string
  coupledWith: string[]
  couplingNotes: DualPathProjectCouplingNote[]
  intentRevision: number
  updatedAt: string
  archiveSections: string[]
}

export interface DualPathProjectShardDetail extends DualPathProjectShardIndexEntry {
  coreSummary: string
  evidenceIds: string[]
  archiveContent?: string
  archiveSection?: string
}

export interface DualPathProjectActivatePayload {
  projectId?: string
  query?: string
  archiveSection?: string
  limit?: number
}

export interface DualPathProjectActivateResponse {
  ok: boolean
  mode: 'index' | 'core' | 'archive' | 'search'
  projects?: DualPathProjectShardIndexEntry[]
  detail?: DualPathProjectShardDetail
  matches?: DualPathProjectShardDetail[]
  error?: string
}

export interface DualPathIngestProjectSliceItem {
  role: 'user' | 'assistant' | 'tool'
  text: string
  toolName?: string
  evidenceId?: string
}

export interface DualPathIngestProjectSlicePayload {
  sessionId: string
  slices: DualPathIngestProjectSliceItem[]
  explicitProjectId?: string
  explicitProjectName?: string
}

export interface DualPathIngestProjectSliceResponse {
  ok: boolean
  updatedProjectIds: string[]
  coupledEdgesAdded: number
}

export type DualPathLibraryLane = 'terminal' | 'desktop' | 'general'

export interface DualPathLibraryCardEntry {
  id: string
  title: string
  lane: DualPathLibraryLane
  source: 'builtin' | 'user'
  doText: string
  avoidText: string
  whyText: string
}

export interface DualPathLibraryTocEntry {
  id: string
  title: string
  lane: DualPathLibraryLane
  source: 'builtin' | 'user'
}

export interface DualPathLibraryLookupPayload {
  query?: string
  lane?: DualPathLibraryLane | 'all'
  cardId?: string
  limit?: number
}

export interface DualPathLibraryLookupResponse {
  ok: boolean
  mode: 'card' | 'search' | 'toc'
  cards: DualPathLibraryCardEntry[]
  toc?: DualPathLibraryTocEntry[]
  userLibraryDir?: string
  error?: string
}

export interface DualPathRecordUserTurnPayload {
  sessionId: string
  text: string
}

export interface DualPathRecordUserTurnResponse {
  ok: boolean
  kind: 'goal' | 'correction' | 'none'
}

export interface DualPathRecordPromptContextPayload {
  sessionId: string
  systemPrompt?: string
  tools?: Array<Record<string, unknown>>
}

export interface DualPathReadEvidencePayload {
  sessionId: string
  evidenceId: string
  offset?: number
  maxChars?: number
}

export interface DualPathReadEvidenceEntry {
  evidenceId: string
  tool: string
  redactedContent: string
  totalChars: number
  truncated: boolean
  recordedAt: string
}

export interface DualPathReadEvidenceResponse {
  ok: boolean
  entry?: DualPathReadEvidenceEntry
  error?: string
}

export interface DualPathExportBundlePayload {
  outputDir?: string
}

export interface DualPathExportBundleResponse {
  ok: boolean
  bundlePath?: string
  manifestPath?: string
  recordCount?: number
  error?: string
}

export const electronDualPathCheckInventory = defineInvokeEventa<InventoryCheck, Required<Pick<DualPathStepPayload, 'requestId' | 'attribution'>>>('eventa:invoke:electron:dual-path:check-inventory')
export const electronDualPathConsultConsciousness = defineInvokeEventa<DualPathConsultConsciousnessResponse, DualPathConsultConsciousnessPayload>('eventa:invoke:electron:dual-path:consult-consciousness')
export const electronDualPathCheckCompletion = defineInvokeEventa<CompletionCheck, DualPathCheckCompletionPayload>('eventa:invoke:electron:dual-path:check-completion')
export const electronDualPathEnsureLocalChatEndpoint = defineInvokeEventa<DualPathEnsureLocalChatEndpointResponse, void | undefined>('eventa:invoke:electron:dual-path:ensure-local-chat-endpoint')
export const electronDualPathGetTaskState = defineInvokeEventa<DualPathGetTaskStateResponse, DualPathGetTaskStatePayload>('eventa:invoke:electron:dual-path:get-task-state')
export const electronDualPathRecordUserTurn = defineInvokeEventa<DualPathRecordUserTurnResponse, DualPathRecordUserTurnPayload>('eventa:invoke:electron:dual-path:record-user-turn')
export const electronDualPathRecordPromptContext = defineInvokeEventa<{ ok: boolean }, DualPathRecordPromptContextPayload>('eventa:invoke:electron:dual-path:record-prompt-context')
export const electronDualPathReadEvidence = defineInvokeEventa<DualPathReadEvidenceResponse, DualPathReadEvidencePayload>('eventa:invoke:electron:dual-path:read-evidence')
export const electronDualPathLookupLibrary = defineInvokeEventa<DualPathLibraryLookupResponse, DualPathLibraryLookupPayload>('eventa:invoke:electron:dual-path:lookup-library')
export const electronDualPathActivateProject = defineInvokeEventa<DualPathProjectActivateResponse, DualPathProjectActivatePayload>('eventa:invoke:electron:dual-path:activate-project')
export const electronDualPathIngestProjectSlice = defineInvokeEventa<DualPathIngestProjectSliceResponse, DualPathIngestProjectSlicePayload>('eventa:invoke:electron:dual-path:ingest-project-slice')
export const electronDualPathExportBundle = defineInvokeEventa<DualPathExportBundleResponse, DualPathExportBundlePayload | undefined>('eventa:invoke:electron:dual-path:export-bundle')
export const electronDualPathGetUserPreferences = defineInvokeEventa<UserPreferenceProfile, void | undefined>('eventa:invoke:electron:dual-path:get-user-preferences')
export const electronDualPathSaveUserPreferences = defineInvokeEventa<UserPreferenceProfile, Partial<UserPreferenceProfile>>('eventa:invoke:electron:dual-path:save-user-preferences')
export const electronDualPathGetConfig = defineInvokeEventa<DualPathConfigView>('eventa:invoke:electron:dual-path:get-config')
export const electronDualPathSaveConfig = defineInvokeEventa<DualPathConfigView, DualPathConfigUpdatePayload>('eventa:invoke:electron:dual-path:save-config')
export const electronDualPathGetStatus = defineInvokeEventa<DualPathRuntimeStatus>('eventa:invoke:electron:dual-path:get-status')
export const electronDualPathSwitchPath = defineInvokeEventa<DualPathRuntimeStatus, DualPathSwitchPayload>('eventa:invoke:electron:dual-path:switch-path')
export const electronDualPathStartGpuServer = defineInvokeEventa<DualPathGpuServerStatus>('eventa:invoke:electron:dual-path:start-gpu-server')
export const electronDualPathStopGpuServer = defineInvokeEventa<DualPathGpuServerStatus>('eventa:invoke:electron:dual-path:stop-gpu-server')
export const electronDualPathSleepGpuServer = defineInvokeEventa<DualPathGpuServerStatus>('eventa:invoke:electron:dual-path:sleep-gpu-server')
export const electronDualPathGetHardwareTier = defineInvokeEventa<DualPathHardwareTierSnapshot>('eventa:invoke:electron:dual-path:get-hardware-tier')
export const electronDualPathGpuActivityChanged = defineEventa<DualPathGpuActivityPayload>('eventa:event:electron:dual-path:gpu-activity-changed')
export const electronDualPathStep = defineInvokeEventa<DualPathStepResponse, DualPathStepPayload>('eventa:invoke:electron:dual-path:step')
export const electronDualPathRunContinualUpdate = defineInvokeEventa<DualPathContinualUpdateResponse, DualPathContinualUpdatePayload | undefined>('eventa:invoke:electron:dual-path:run-continual-update')
export const electronDualPathRevokePreference = defineInvokeEventa<DualPathRevokePreferenceResponse, DualPathRevokePreferencePayload | undefined>('eventa:invoke:electron:dual-path:revoke-preference')
export const electronDualPathDelegateOnce = defineInvokeEventa<DualPathDelegateOnceResponse, DualPathDelegateOncePayload>('eventa:invoke:electron:dual-path:delegate-once')
export const electronDualPathGetPrefStatus = defineInvokeEventa<DualPathPrefStatusResponse>('eventa:invoke:electron:dual-path:get-pref-status')
export const electronDualPathGetAutonomyCurve = defineInvokeEventa<{ currentWeekId: string, totalEpisodes: number, points: DualPathWeeklyAutonomyPoint[] }, void | undefined>('eventa:invoke:electron:dual-path:get-autonomy-curve')
export const electronDualPathCompilePersonaVector = defineInvokeEventa<DualPathCompilePersonaVectorResponse, DualPathCompilePersonaVectorPayload | undefined>('eventa:invoke:electron:dual-path:compile-persona-vector')
