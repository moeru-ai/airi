import type { ContextTokenBudget } from './context-budget'

/** Where an input-token number came from. An estimate must not use a counted source. */
export type ContextTokenSource
  = | 'provider-counted'
    | 'local-tokenizer'
    | 'estimated'
    | 'unavailable'

/**
 * Token measurement for one provider request.
 * The payload is the projected request, including the system prompt, tool schemas,
 * current input, tool results, and protocol wrapping that the projector included.
 */
export interface ContextTokenUsage {
  inputTokens: number
  outputReserveTokens: number
  contextWindowTokens: number
  source: ContextTokenSource
  model: string
  providerId: string
}

/** Counts one projected request without a network call. */
export interface LocalTokenTokenizer {
  countTokens: (payload: unknown) => number
}

/** Counts one projected request with a provider API. The caller selects the capability. */
export interface ContextTokenCounter {
  capability: 'openai-responses-input-tokens'
  cacheScope?: string
  countInputTokens: (payload: unknown, signal?: AbortSignal) => Promise<number>
}

/** Exact provider counts that are safe to reuse for the same payload, model, and provider. */
export interface ContextTokenCountCache {
  read: (key: string) => number | undefined
  write: (key: string, inputTokens: number) => void
}

export interface ContextTokenIdentity {
  model: string
  providerId: string
  contextWindowTokens?: number
  outputReserveTokens: number
}

/**
 * The retained tool receipts and user messages do not fit this model window.
 * Callers must keep the original history. This error does not delete execution evidence.
 */
export class ContextAdmissionError extends Error {
  readonly usage: ContextTokenUsage

  constructor(usage: ContextTokenUsage) {
    super(`Retained tool receipts and user messages need ${usage.inputTokens} input tokens. The context window has ${usage.contextWindowTokens} tokens. The request was refused. Execution receipts were not removed. The count source is ${usage.source}.`)
    this.name = 'ContextAdmissionError'
    this.usage = usage
  }
}

const IMAGE_TOKEN_ALLOWANCE = 1600
const NEAR_THRESHOLD_FRACTION = 0.8
const PROVIDER_COUNT_TIMEOUT_MS = 1500

const CJK = /[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/u

function isInlineImageDataUrl(value: string) {
  return value.slice(0, 11).toLowerCase() === 'data:image/' && value.includes(';base64,')
}

function estimateTextTokens(text: string) {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (CJK.test(char))
      cjk += 1
    else if (!/\s/u.test(char))
      other += 1
  }
  return cjk + Math.ceil(other / 4)
}

interface EstimateParts {
  textTokens: number
  images: number
  opaque: boolean
}

function addEstimate(value: unknown, parts: EstimateParts) {
  if (typeof value === 'string') {
    if (isInlineImageDataUrl(value))
      parts.images += 1
    else
      parts.textTokens += estimateTextTokens(value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    parts.textTokens += estimateTextTokens(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value)
      addEstimate(item, parts)
    return
  }
  if (value && typeof value === 'object') {
    if ('type' in value && (
      (value.type === 'input_audio' && 'input_audio' in value)
      || value.type === 'input_file'
      || value.type === 'input_video'
      || (value.type === 'file' && 'file' in value)
      || ((value.type === 'reasoning' || value.type === 'compaction') && 'encrypted_content' in value && typeof value.encrypted_content === 'string')
    )) {
      parts.opaque = true
      return
    }
    for (const [key, child] of Object.entries(value)) {
      parts.textTokens += estimateTextTokens(key)
      addEstimate(child, parts)
    }
  }
}

function usageFrom(identity: ContextTokenIdentity, inputTokens: number, source: ContextTokenSource): ContextTokenUsage {
  return {
    inputTokens,
    outputReserveTokens: identity.outputReserveTokens,
    contextWindowTokens: identity.contextWindowTokens ?? 0,
    source,
    model: identity.model,
    providerId: identity.providerId,
  }
}

/**
 * Estimates input tokens for one projected request.
 * CJK characters count as one token. Other visible characters count as one token per four characters.
 * Each inline image adds a fixed allowance. The source is always `estimated`.
 *
 * @example
 * estimateContextTokenUsage('你好', { model: 'm', providerId: 'p', outputReserveTokens: 0 })
 * // => inputTokens 2, source 'estimated'
 */
export function estimateContextTokenUsage(payload: unknown, identity: ContextTokenIdentity): ContextTokenUsage {
  try {
    const parts: EstimateParts = { textTokens: 0, images: 0, opaque: false }
    addEstimate(payload, parts)
    if (parts.opaque)
      return usageFrom(identity, 0, 'unavailable')
    return usageFrom(identity, parts.textTokens + (parts.images * IMAGE_TOKEN_ALLOWANCE), 'estimated')
  }
  catch {
    return usageFrom(identity, 0, 'unavailable')
  }
}

function cacheKey(identity: ContextTokenIdentity, counter: ContextTokenCounter, payload: unknown) {
  let hash = 0xCBF29CE484222325n
  const prime = 0x100000001B3n
  const text = `${identity.providerId}\0${identity.model}\0${counter.capability}\0${counter.cacheScope ?? ''}\0${JSON.stringify(payload)}`
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index))
    hash = (hash * prime) & 0xFFFFFFFFFFFFFFFFn
  }
  return hash.toString(16)
}

function nearThreshold(estimate: ContextTokenUsage, budget?: Pick<ContextTokenBudget, 'inputBudgetTokens'>) {
  const inputBudgetTokens = budget?.inputBudgetTokens
  if (inputBudgetTokens === undefined)
    return false
  if (estimate.source === 'unavailable')
    return true
  if (inputBudgetTokens === 0)
    return estimate.inputTokens > 0
  return estimate.inputTokens >= Math.floor(inputBudgetTokens * NEAR_THRESHOLD_FRACTION)
}

function finiteTokenCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0
}

async function readProviderCount(counter: ContextTokenCounter, payload: unknown, callerSignal?: AbortSignal) {
  const deadline = AbortSignal.timeout(PROVIDER_COUNT_TIMEOUT_MS)
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const rejectOnAbort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', rejectOnAbort, { once: true })
  try {
    const result = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return counter.countInputTokens(payload, signal)
    })
    return await Promise.race([result, aborted.promise])
  }
  finally {
    signal.removeEventListener('abort', rejectOnAbort)
  }
}

/**
 * Measures one projected provider request.
 * The provider count runs near the Compact threshold or for opaque input with a known window.
 * The cache includes the payload, model, provider and endpoint.
 * A failed or slow count keeps the local result.
 */
export async function measureRequestTokenUsage(input: {
  payload: unknown
  identity: ContextTokenIdentity
  budget?: Pick<ContextTokenBudget, 'inputBudgetTokens'>
  counter?: ContextTokenCounter
  localTokenizer?: LocalTokenTokenizer
  cache?: ContextTokenCountCache
  signal?: AbortSignal
}): Promise<ContextTokenUsage> {
  input.signal?.throwIfAborted()
  const estimate = estimateContextTokenUsage(input.payload, input.identity)
  if (input.counter && nearThreshold(estimate, input.budget)) {
    let key: string | undefined
    try {
      key = input.cache ? cacheKey(input.identity, input.counter, input.payload) : undefined
    }
    catch {
      // A request that cannot be serialized has no cache key.
    }
    const cached = key ? input.cache?.read(key) : undefined
    if (cached !== undefined && finiteTokenCount(cached))
      return usageFrom(input.identity, cached, 'provider-counted')

    try {
      const counted = await readProviderCount(input.counter, input.payload, input.signal)
      input.signal?.throwIfAborted()
      if (finiteTokenCount(counted)) {
        if (key)
          input.cache?.write(key, counted)
        return usageFrom(input.identity, counted, 'provider-counted')
      }
    }
    catch {
      input.signal?.throwIfAborted()
    }
  }

  if (input.localTokenizer) {
    try {
      const counted = input.localTokenizer.countTokens(input.payload)
      if (finiteTokenCount(counted))
        return usageFrom(input.identity, counted, 'local-tokenizer')
    }
    catch {
      // A broken local tokenizer must not block the estimate.
    }
  }

  return estimate
}

/**
 * Refuses a request whose retained floor cannot fit the model window.
 * An estimate must exceed the full window. A counted value must exceed the window minus the output reserve.
 * `unavailable` does not refuse the request.
 */
export function fitsContextWindow(usage: ContextTokenUsage) {
  if (usage.source === 'unavailable' || usage.contextWindowTokens <= 0)
    return true

  const limit = usage.source === 'estimated'
    ? usage.contextWindowTokens
    : Math.max(0, usage.contextWindowTokens - usage.outputReserveTokens)
  return usage.inputTokens <= limit
}

export function assertRetainedContextFits(usage: ContextTokenUsage) {
  if (!fitsContextWindow(usage))
    throw new ContextAdmissionError(usage)
}

/** Keeps a small exact-payload cache. Older keys leave first. */
export function createContextTokenCountCache(limit = 32): ContextTokenCountCache {
  const entries = new Map<string, number>()
  return {
    read(key) {
      const value = entries.get(key)
      if (value === undefined)
        return undefined
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    write(key, inputTokens) {
      entries.delete(key)
      entries.set(key, inputTokens)
      while (entries.size > limit) {
        const oldest = entries.keys().next().value
        if (oldest === undefined)
          break
        entries.delete(oldest)
      }
    },
  }
}
