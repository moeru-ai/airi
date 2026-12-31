import type {
  ChatMessage,
  DecisionInputSnapshot,
  ModelPathProvider,
  ModelProposal,
} from '../types'

export type OpenLocalPurpose = 'action_selection' | 'chat' | 'compact' | 'fact_check' | 'escalation'

export interface OpenLocalClientOptions {
  baseUrl: string
  adapterProfile?: string
  enablePreferenceAdapter?: boolean
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface InterventionEligibility {
  enableIntervention: boolean
  reason: string
}

export interface OpenLocalToolDefinition {
  type?: 'function'
  name?: string
  description?: string
  parameters?: Record<string, unknown>
  function?: {
    name: string
    description?: string
    parameters?: Record<string, unknown>
  }
  [key: string]: unknown
}

export interface OpenLocalChatToolsResponse {
  text?: string
  toolCalls?: Array<Record<string, unknown>>
  raw?: string
  adapterActive?: boolean
  prefAdapterActive?: boolean
  hooksActive?: number
  purpose?: string
  error?: string
  [key: string]: unknown
}

export interface OpenLocalPrefStatusResponse {
  loaded: boolean
  adapter_id?: string | null
  delta_sha256?: string | null
  base_model_sha256?: string | null
  preference_revision?: number | null
  active_hooks?: number
  veto_approved?: boolean | null
  hooksActive?: number
  error?: string
  [key: string]: unknown
}

export function resolvePreferenceAdapterFlag(
  purpose: OpenLocalPurpose,
  requested?: boolean,
): boolean {
  return purpose === 'chat' && Boolean(requested)
}

interface OpenLocalProposeResponse {
  candidateKey?: string
  raw?: string
  scores?: Record<string, number>
  adapterActive?: boolean
  adapterProfile?: string
  vramAllocatedMb?: number
  fallbackReason?: string
  fallback?: boolean
  hookFailed?: boolean
  rejectedProfile?: boolean
  error?: string
  code?: string
}

interface OpenLocalChatResponse {
  text?: string
  adapterActive?: boolean
  hooksActive?: number
  error?: string
}

export interface OpenLocalCompactResponse {
  summary: string
  hooksActive?: number
  adapterActive?: boolean
  [key: string]: unknown
}

export function computeInterventionEligibility(
  snapshot: DecisionInputSnapshot,
  adapterProfile?: string,
  purpose: OpenLocalPurpose = 'action_selection',
): InterventionEligibility {
  if (purpose !== 'action_selection') {
    return {
      enableIntervention: false,
      reason: `purpose_${purpose}_never_mounts_hooks`,
    }
  }

  if (!adapterProfile) {
    return {
      enableIntervention: false,
      reason: 'no_adapter_profile',
    }
  }

  if (
    snapshot.pending
    && snapshot.pending.outcome === 'unknown'
    && snapshot.pending.dispatch !== 'not_sent'
  ) {
    return {
      enableIntervention: false,
      reason: 'pending_write_recovery_disables_hooks',
    }
  }

  if (snapshot.allowedKeys.length < 2) {
    return {
      enableIntervention: false,
      reason: 'fewer_than_two_legal_candidates',
    }
  }

  return {
    enableIntervention: true,
    reason: 'eligible_action_selection',
  }
}

function extractHookFailureReason(status: number, body: OpenLocalProposeResponse, rawText: string): string | undefined {
  if (body.hookFailed || body.rejectedProfile || body.fallback)
    return body.fallbackReason ?? body.error ?? body.code ?? 'hook_or_profile_rejected'

  const combined = `${body.code ?? ''} ${body.error ?? ''} ${rawText}`.toLowerCase()
  if (
    status >= 400
    && (
      combined.includes('hook')
      || combined.includes('adapter')
      || combined.includes('profile')
      || combined.includes('loreft')
      || combined.includes('intervention')
      || combined.includes('fallback')
    )
  ) {
    return body.error ?? body.code ?? `http_${status}_hook_failure`
  }

  return undefined
}

export class OpenLocalClient implements ModelPathProvider {
  readonly kind = 'open-local' as const
  private readonly baseUrl: string
  private readonly adapterProfile?: string
  private readonly enablePreferenceAdapter: boolean
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: OpenLocalClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.adapterProfile = options.adapterProfile
    this.enablePreferenceAdapter = Boolean(options.enablePreferenceAdapter)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  async propose(snapshot: DecisionInputSnapshot, signal?: AbortSignal): Promise<ModelProposal> {
    const startedAt = performance.now()
    const eligibility = computeInterventionEligibility(snapshot, this.adapterProfile, 'action_selection')

    const firstAttempt = await this.requestPropose(snapshot, eligibility.enableIntervention, signal)
    let resolvedData: OpenLocalProposeResponse
    let fallbackReason: string | undefined

    if (!firstAttempt.ok) {
      if (eligibility.enableIntervention && firstAttempt.hookFailureReason) {
        fallbackReason = firstAttempt.hookFailureReason
        const retryAttempt = await this.requestPropose(snapshot, false, signal)
        if (!retryAttempt.ok) {
          throw new Error(
            `OpenLocalClient /v1/propose fallback failed after "${fallbackReason}": ${retryAttempt.errorMessage}`,
          )
        }
        resolvedData = retryAttempt.data
      }
      else {
        throw new Error(`OpenLocalClient /v1/propose failed: ${firstAttempt.errorMessage}`)
      }
    }
    else {
      resolvedData = firstAttempt.data
    }

    const data = resolvedData
    const candidateKey = typeof data.candidateKey === 'string' ? data.candidateKey.trim() : ''
    if (!candidateKey || !snapshot.allowedKeys.includes(candidateKey)) {
      throw new Error(
        `OpenLocalClient /v1/propose returned invalid candidateKey "${candidateKey}" (allowed: ${snapshot.allowedKeys.join(', ')})`,
      )
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt))
    const adapterActive = fallbackReason
      ? false
      : Boolean(data.adapterActive ?? eligibility.enableIntervention)

    return {
      path: 'open-local',
      candidateKey,
      raw: typeof data.raw === 'string' ? data.raw : candidateKey,
      scores: data.scores,
      adapterActive,
      adapterProfile: adapterActive ? (data.adapterProfile ?? this.adapterProfile) : undefined,
      vramAllocatedMb: data.vramAllocatedMb,
      fallbackReason: fallbackReason ?? data.fallbackReason,
      latencyMs,
    }
  }

  async chat(
    messages: ChatMessage[],
    signal?: AbortSignal,
    options?: { enablePrefAdapter?: boolean, maxNewTokens?: number },
  ): Promise<{ text: string, adapterActive: boolean, hooksActive?: number }> {
    const enablePrefAdapter = resolvePreferenceAdapterFlag(
      'chat',
      options?.enablePrefAdapter ?? this.enablePreferenceAdapter,
    )
    const { data, ok, status, rawText } = await this.requestJson<OpenLocalChatResponse>(
      '/v1/chat',
      'POST',
      {
        messages,
        enablePrefAdapter,
        ...(options?.maxNewTokens !== undefined ? { maxNewTokens: options.maxNewTokens } : {}),
      },
      signal,
    )
    if (!ok) {
      throw new Error(`OpenLocalClient /v1/chat HTTP ${status}: ${data.error ?? rawText}`)
    }
    return {
      text: typeof data.text === 'string' ? data.text : '',
      adapterActive: Boolean(data.adapterActive ?? false),
      hooksActive: typeof data.hooksActive === 'number' ? data.hooksActive : 0,
    }
  }

  async proposeToolCall(
    messages: ChatMessage[],
    tools?: OpenLocalToolDefinition[],
    maxNewTokens?: number,
    signal?: AbortSignal,
    options?: { purpose?: OpenLocalPurpose, enablePrefAdapter?: boolean },
  ): Promise<OpenLocalChatToolsResponse> {
    const purpose: OpenLocalPurpose = options?.purpose ?? 'action_selection'
    const enablePrefAdapter = resolvePreferenceAdapterFlag(
      purpose,
      options?.enablePrefAdapter ?? this.enablePreferenceAdapter,
    )
    const payload: Record<string, unknown> = {
      messages,
      purpose,
      enablePrefAdapter,
      ...(tools !== undefined ? { tools } : {}),
      ...(maxNewTokens !== undefined ? { maxNewTokens } : {}),
    }
    const { data, ok, status, rawText } = await this.requestJson<OpenLocalChatToolsResponse>(
      '/v1/chat/tools',
      'POST',
      payload,
      signal,
    )
    if (!ok) {
      throw new Error(`OpenLocalClient /v1/chat/tools HTTP ${status}: ${data.error ?? rawText}`)
    }
    return data
  }

  async loadPreferenceAdapter(
    deltaPath: string,
    manifestPath: string,
    options?: { allowVetoedForTest?: boolean },
    signal?: AbortSignal,
  ): Promise<OpenLocalPrefStatusResponse> {
    const payload: Record<string, unknown> = {
      deltaPath,
      manifestPath,
      ...(options?.allowVetoedForTest ? { allowVetoedForTest: true } : {}),
    }
    const { data, ok, status, rawText } = await this.requestJson<OpenLocalPrefStatusResponse>(
      '/v1/pref/load',
      'POST',
      payload,
      signal,
    )
    if (!ok) {
      throw new Error(`OpenLocalClient /v1/pref/load HTTP ${status}: ${data.error ?? rawText}`)
    }
    return data
  }

  async unloadPreferenceAdapter(signal?: AbortSignal): Promise<OpenLocalPrefStatusResponse> {
    const { data, ok, status, rawText } = await this.requestJson<OpenLocalPrefStatusResponse>(
      '/v1/pref/unload',
      'POST',
      {},
      signal,
    )
    if (!ok) {
      throw new Error(`OpenLocalClient /v1/pref/unload HTTP ${status}: ${data.error ?? rawText}`)
    }
    return data
  }

  async getPreferenceStatus(signal?: AbortSignal): Promise<OpenLocalPrefStatusResponse> {
    const { data, ok, status, rawText } = await this.requestJson<OpenLocalPrefStatusResponse>(
      '/v1/pref/status',
      'GET',
      undefined,
      signal,
    )
    if (!ok) {
      throw new Error(`OpenLocalClient /v1/pref/status HTTP ${status}: ${data.error ?? rawText}`)
    }
    return data
  }

  async compact(prefixItems: unknown[] | string, signal?: AbortSignal): Promise<OpenLocalCompactResponse> {
    const prefixText = Array.isArray(prefixItems)
      ? prefixItems.join('\n')
      : String(prefixItems)
    const { data, ok, status, rawText } = await this.requestJson<OpenLocalCompactResponse>(
      '/v1/compact',
      'POST',
      {
        prefixText,
        enablePrefAdapter: resolvePreferenceAdapterFlag('compact', this.enablePreferenceAdapter),
      },
      signal,
    )
    if (!ok) {
      const errMsg = typeof data.error === 'string' ? data.error : rawText
      throw new Error(`OpenLocalClient /v1/compact HTTP ${status}: ${errMsg}`)
    }
    return data
  }

  async health(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { data, ok, status, rawText } = await this.requestJson<Record<string, unknown>>(
      '/health',
      'GET',
      undefined,
      signal,
    )
    if (!ok) {
      throw new Error(`OpenLocalClient /health HTTP ${status}: ${rawText}`)
    }
    return data
  }

  private async requestPropose(
    snapshot: DecisionInputSnapshot,
    enableIntervention: boolean,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true, data: OpenLocalProposeResponse }
    | { ok: false, errorMessage: string, hookFailureReason?: string }
  > {
    const payload = {
      purpose: 'action_selection' as const,
      systemPrompt: snapshot.systemPrompt,
      userPrompt: snapshot.userPrompt,
      allowedKeys: snapshot.allowedKeys,
      enableIntervention,
      enablePrefAdapter: resolvePreferenceAdapterFlag('action_selection', this.enablePreferenceAdapter),
      adapterProfile: enableIntervention ? this.adapterProfile : undefined,
      inputFingerprint: snapshot.inputFingerprint,
    }

    const { data, ok, status, rawText } = await this.requestJson<OpenLocalProposeResponse>(
      '/v1/propose',
      'POST',
      payload,
      signal,
    )

    const hookFailureReason = extractHookFailureReason(status, data, rawText)
    if (!ok || hookFailureReason) {
      return {
        ok: false,
        errorMessage: data.error ?? (rawText || `HTTP ${status}`),
        hookFailureReason,
      }
    }

    if (typeof data.candidateKey !== 'string') {
      return {
        ok: false,
        errorMessage: data.error ?? 'Missing candidateKey in /v1/propose response',
      }
    }

    return { ok: true, data }
  }

  private async requestJson<T extends object>(
    path: string,
    method: 'GET' | 'POST',
    body: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean, status: number, data: T, rawText: string }> {
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted)
        controller.abort(signal.reason)
      else
        signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      controller.abort(new Error(`OpenLocalClient request timed out after ${this.timeoutMs}ms`))
    }, this.timeoutMs)

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })

      const rawText = await response.text()
      let data = {} as T
      if (rawText) {
        try {
          data = JSON.parse(rawText) as T
        }
        catch {
          if (response.ok)
            throw new Error(`OpenLocalClient ${path} returned invalid JSON: ${rawText}`)
        }
      }

      return {
        ok: response.ok,
        status: response.status,
        data,
        rawText,
      }
    }
    finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
