import type {
  ChatMessage,
  DecisionInputSnapshot,
  ModelPathProvider,
  ModelProposal,
} from '../types'

import process from 'node:process'

export interface ClosedApiTokenUsage {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
}

export interface ClosedApiProviderOptions {
  baseUrl: string
  apiKey?: string
  model: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxRetries?: number
  retryBackoffMs?: number
}

interface OpenAIChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string, text?: string }> | null
    }
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
  error?: {
    message?: string
  }
}

type ParseResult
  = | { ok: true, candidateKey: string }
    | { ok: false, reason: string }

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503])
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_BACKOFF_MS = 100
const MAX_RETRY_BACKOFF_MS = 2_000

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '')
  if (!normalized)
    throw new Error('ClosedApiProvider baseUrl must not be empty')
  if (normalized.endsWith('/chat/completions'))
    return normalized
  if (/\/v\d+(?:alpha|beta)?(?:\/openai)?$/i.test(normalized))
    return `${normalized}/chat/completions`
  return `${normalized}/v1/chat/completions`
}

export function createClosedApiProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: Partial<ClosedApiProviderOptions>,
): ClosedApiProvider | undefined {
  const rawApiKey = options?.apiKey ?? env.AIRI_CLOSED_API_KEY ?? env.OPENAI_API_KEY
  const apiKey = rawApiKey?.trim()
  if (!apiKey)
    return undefined

  const baseUrl = (
    options?.baseUrl
    ?? env.AIRI_CLOSED_API_BASE_URL
    ?? env.OPENAI_BASE_URL
    ?? 'https://api.openai.com'
  ).trim() || 'https://api.openai.com'

  const model = (
    options?.model
    ?? env.AIRI_CLOSED_API_MODEL
    ?? env.OPENAI_MODEL
    ?? 'gpt-4o-mini'
  ).trim() || 'gpt-4o-mini'

  return new ClosedApiProvider({
    ...options,
    baseUrl,
    apiKey,
    model,
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error)
    return signal.reason
  if (signal.reason !== undefined)
    return new Error(String(signal.reason))
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    return Promise.reject(toAbortError(signal))
  if (ms <= 0)
    return Promise.resolve()

  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer !== undefined)
        clearTimeout(timer)
      reject(toAbortError(signal))
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function parseUsage(raw: OpenAIChatCompletionResponse['usage']): ClosedApiTokenUsage | undefined {
  if (!raw || typeof raw !== 'object')
    return undefined

  const promptTokens = typeof raw.prompt_tokens === 'number' && Number.isFinite(raw.prompt_tokens)
    ? raw.prompt_tokens
    : undefined
  const completionTokens = typeof raw.completion_tokens === 'number' && Number.isFinite(raw.completion_tokens)
    ? raw.completion_tokens
    : undefined
  const totalTokens = typeof raw.total_tokens === 'number' && Number.isFinite(raw.total_tokens)
    ? raw.total_tokens
    : undefined

  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined)
    return undefined

  return { promptTokens, completionTokens, totalTokens }
}

function extractMessageContent(content: string | Array<{ type?: string, text?: string }> | null | undefined): string {
  if (typeof content === 'string')
    return content
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function renderUserPrompt(snapshot: DecisionInputSnapshot): string {
  const sections: string[] = [snapshot.userPrompt]

  if (snapshot.appliedSummary?.text) {
    sections.push(
      `[Applied Summary seq=${snapshot.appliedSummary.coveredThroughSeq} rev=${snapshot.appliedSummary.intentRevision}]: ${snapshot.appliedSummary.text}`,
    )
  }

  if (snapshot.evidence.length > 0) {
    const evidenceLines = snapshot.evidence.map((entry) => {
      const versionPart = entry.version !== undefined ? ` v${entry.version}` : ''
      const stalePart = entry.stale ? ' (stale)' : ''
      return `- [${entry.source}] ${entry.targetId}${versionPart}: ${entry.fact}${stalePart}`
    })
    sections.push(`[Evidence]:\n${evidenceLines.join('\n')}`)
  }

  if (snapshot.candidates.length > 0) {
    const candidateLines = snapshot.candidates
      .filter(candidate => snapshot.allowedKeys.includes(candidate.key))
      .map(candidate => `- ${candidate.key}: [${candidate.actionKind}] ${candidate.label}`)
    if (candidateLines.length > 0)
      sections.push(`[Allowed Candidates]:\n${candidateLines.join('\n')}`)
  }

  return sections.join('\n\n')
}

function parseStrictCandidateKey(raw: string, snapshot: DecisionInputSnapshot): ParseResult {
  const trimmed = raw.trim()
  if (!trimmed)
    return { ok: false, reason: 'empty_response' }

  const allowedSet = new Set(snapshot.allowedKeys)
  const knownKeys = Array.from(new Set([
    ...snapshot.allowedKeys,
    ...snapshot.candidates.map(c => c.key),
  ])).filter(Boolean)

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return { ok: false, reason: 'malformed_json_object' }

      if (
        Array.isArray(parsed.candidateKeys)
        || Array.isArray(parsed.keys)
        || Array.isArray(parsed.candidates)
        || Array.isArray(parsed.actions)
      ) {
        return { ok: false, reason: 'multi_candidate_not_allowed' }
      }

      if (typeof parsed.candidateKey !== 'string')
        return { ok: false, reason: 'missing_candidate_key' }

      const candidateKey = parsed.candidateKey.trim()
      if (!allowedSet.has(candidateKey))
        return { ok: false, reason: `invalid_candidate_key:${candidateKey}` }

      return { ok: true, candidateKey }
    }
    catch {
      return { ok: false, reason: 'malformed_json' }
    }
  }

  // Exact match for a single allowed key
  if (allowedSet.has(trimmed))
    return { ok: true, candidateKey: trimmed }

  // Detect multiple candidate keys mentioned in raw text (e.g. "X and Y", "X, Y", "X\nY")
  const mentionedKeys = knownKeys.filter((key) => {
    const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(key)}(?![A-Za-z0-9_-])`)
    return pattern.test(trimmed)
  })

  if (mentionedKeys.length > 1)
    return { ok: false, reason: `multi_candidate_not_allowed:${mentionedKeys.join(',')}` }

  // Single token with trivial wrapping quotes/backticks/period only
  const stripped = trimmed.replace(/^[`"'[\]()\s]+|[`"'[\]().,;\s]+$/g, '')
  if (stripped && stripped === mentionedKeys[0] && allowedSet.has(stripped)) {
    // Reject if extra prose surrounds the key (e.g. "choose X then Y" or "not X")
    if (trimmed.length <= stripped.length + 3)
      return { ok: true, candidateKey: stripped }
  }

  if (mentionedKeys.length === 1 && !allowedSet.has(mentionedKeys[0]))
    return { ok: false, reason: `invalid_candidate_key:${mentionedKeys[0]}` }

  return { ok: false, reason: `malformed_candidate_response:${trimmed}` }
}

export class ClosedApiProvider implements ModelPathProvider {
  readonly kind = 'closed-api' as const
  private readonly endpointUrl: string
  private readonly apiKey?: string
  private readonly model: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly retryBackoffMs: number
  private lastUsage?: ClosedApiTokenUsage

  constructor(options: ClosedApiProviderOptions) {
    this.endpointUrl = resolveChatCompletionsUrl(options.baseUrl)
    this.apiKey = options.apiKey
    this.model = options.model
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES)
    this.retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS)
  }

  getLastUsage(): ClosedApiTokenUsage | undefined {
    return this.lastUsage ? { ...this.lastUsage } : undefined
  }

  async propose(snapshot: DecisionInputSnapshot, signal?: AbortSignal): Promise<ModelProposal> {
    const startedAt = performance.now()
    const payload = {
      model: this.model,
      messages: [
        { role: 'system', content: snapshot.systemPrompt },
        { role: 'user', content: renderUserPrompt(snapshot) },
      ],
      temperature: 0,
      max_tokens: 32,
    }

    const data = await this.postChatCompletions(payload, signal)
    const raw = extractMessageContent(data.choices?.[0]?.message?.content)
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt))

    const parsed = parseStrictCandidateKey(raw, snapshot)
    if (parsed.ok) {
      return {
        path: 'closed-api',
        candidateKey: parsed.candidateKey,
        raw,
        adapterActive: false,
        latencyMs,
      }
    }

    const clarifyCandidate = snapshot.candidates.find(
      candidate => candidate.actionKind === 'clarify' && snapshot.allowedKeys.includes(candidate.key),
    )
    if (clarifyCandidate) {
      return {
        path: 'closed-api',
        candidateKey: clarifyCandidate.key,
        raw,
        adapterActive: false,
        fallbackReason: parsed.reason,
        latencyMs,
      }
    }

    throw new Error(`ClosedApiProvider rejected proposal (${parsed.reason}): ${raw}`)
  }

  async chat(
    messages: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<{ text: string, adapterActive: boolean, hooksActive?: number }> {
    const data = await this.postChatCompletions({
      model: this.model,
      messages,
    }, signal)
    const text = extractMessageContent(data.choices?.[0]?.message?.content)
    return {
      text,
      adapterActive: false,
      hooksActive: 0,
    }
  }

  private async postChatCompletions(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<OpenAIChatCompletionResponse> {
    const controller = new AbortController()
    const onAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted)
        controller.abort(signal.reason)
      else
        signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      controller.abort(new Error(`ClosedApiProvider request timed out after ${this.timeoutMs}ms`))
    }, this.timeoutMs)

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      }
      if (this.apiKey)
        headers.Authorization = `Bearer ${this.apiKey}`

      const serializedBody = JSON.stringify(body)

      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        if (controller.signal.aborted)
          throw toAbortError(controller.signal)

        const response = await this.fetchImpl(this.endpointUrl, {
          method: 'POST',
          headers,
          body: serializedBody,
          signal: controller.signal,
        })

        if (!response.ok && RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < this.maxRetries) {
          // Drain body if readable so underlying HTTP sockets can be reused cleanly.
          await response.text().catch(() => '')
          const delayMs = Math.min(MAX_RETRY_BACKOFF_MS, this.retryBackoffMs * (2 ** attempt))
          await sleepWithSignal(delayMs, controller.signal)
          continue
        }

        const text = await response.text()
        let parsed: OpenAIChatCompletionResponse = {}
        if (text) {
          try {
            parsed = JSON.parse(text) as OpenAIChatCompletionResponse
          }
          catch {
            if (!response.ok)
              throw new Error(`ClosedApiProvider HTTP ${response.status}: ${text}`)
            throw new Error(`ClosedApiProvider returned invalid JSON: ${text}`)
          }
        }

        if (!response.ok) {
          const message = parsed.error?.message ?? text ?? `HTTP ${response.status}`
          throw new Error(`ClosedApiProvider HTTP ${response.status}: ${message}`)
        }

        this.lastUsage = parseUsage(parsed.usage)
        return parsed
      }

      throw new Error('ClosedApiProvider retry loop exited unexpectedly')
    }
    finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}
