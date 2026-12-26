import type { Attributes } from '@opentelemetry/api'

import type { GenAiMetrics } from '../../../otel'
import type { ConfigKVService } from '../../adapters/config-kv'
import type { SpeechBilling } from '../billing/speech-billing'
import type { LlmRouterService } from '../llm-router'
import type { ProviderCatalogService } from '../provider-catalog'
import type { VoicePackService } from '../voice-packs'
import type { VoiceUsageMeter } from '../voice-usage'

import { Buffer } from 'node:buffer'

import { useLogger } from '@guiiai/logg'
import { context, SpanStatusCode, trace } from '@opentelemetry/api'
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions'
import { ApiError, createBadRequestError, createPaymentRequiredError } from '@proj-airi/backend-shared/http'
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
} from '@proj-airi/trace-kit/semconv'
import { check, pipe, safeParse, string, transform } from 'valibot'

import { nanoid } from '../../../utils/id'
import {
  AIRI_ATTR_BILLING_FLUX_CONSUMED,
  AIRI_ATTR_GEN_AI_OPERATION_KIND,
} from '../../../utils/observability'

const tracer = trace.getTracer('v1-completions')

const SAFE_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'transfer-encoding',
  'cache-control',
])

const SAFE_ERROR_RESPONSE_HEADERS = new Set([
  'content-type',
  'retry-after',
])

/**
 * The language of the speech text, as a BCP 47 tag such as `en-US` or `ja`.
 * The output is the canonical form, so adapters compare tags without case handling: `ZH-cn` becomes `zh-CN`.
 * Each TTS adapter decides which languages its provider reads.
 */
const speechLanguageSchema = pipe(
  string(),
  check(isLanguageTag, 'must be a BCP 47 language tag'),
  transform(tag => Intl.getCanonicalLocales(tag)[0]!),
)

/** `Intl.getCanonicalLocales` parses BCP 47 and throws a `RangeError` for a malformed tag. */
function isLanguageTag(value: string): boolean {
  try {
    return Intl.getCanonicalLocales(value).length === 1
  }
  catch {
    return false
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value == null || Array.isArray(value))
    return undefined
  return value as Record<string, unknown>
}

function readOptionalNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined
}

export interface OpenAiSpeechServiceDeps {
  configKV: ConfigKVService
  speechBilling: SpeechBilling
  llmRouter: LlmRouterService
  voicePackService: VoicePackService
  providerCatalogService: ProviderCatalogService
  genAi?: GenAiMetrics | null
  voiceUsage?: VoiceUsageMeter | null
}

export interface OpenAiSpeechRequest {
  userId: string
  body: Record<string, unknown>
  sessionId?: string
  abortSignal?: AbortSignal
}

type TtsTrigger = 'auto' | 'manual'
interface TtsAnalyticsContext {
  trigger: TtsTrigger
  source: 'audio.speech' | 'chat_auto_tts' | 'manual_preview' | 'settings_test'
  turnId?: string
}

/**
 * Runs the OpenAI-shaped text-to-speech gateway flow.
 *
 * Use when:
 * - The HTTP route has parsed an authenticated `/audio/speech` request and
 *   needs domain orchestration for billing, routing, tracing, and logging.
 *
 * Expects:
 * - `body` is the parsed JSON request body.
 * - Auth and route guards have already run.
 *
 * Returns:
 * - A gateway `Response` with safe upstream headers and audio body.
 */
export function createOpenAiSpeechService(deps: OpenAiSpeechServiceDeps) {
  const logger = useLogger('v1-completions').useGlobalConfig()

  async function handleSpeechRequest(input: OpenAiSpeechRequest): Promise<Response> {
    const requestId = nanoid()
    const requestedModel = typeof input.body.model === 'string' ? input.body.model : 'auto'
    let requestModel = requestedModel
    const requestVoice = typeof input.body.voice === 'string' ? input.body.voice : undefined
    const inputText = typeof input.body.input === 'string' ? input.body.input : ''
    const analytics = ttsAnalyticsContext(input.body)
    const language = speechLanguage(input.body)

    const voicePackRequest = await voicePackRequestOptions(input.body, {
      requestedModel,
      voice: requestVoice,
      voicePackService: deps.voicePackService,
    })
    requestModel = voicePackRequest.model ?? requestModel
    if (requestModel === 'auto')
      requestModel = await deps.configKV.getOrThrow('DEFAULT_TTS_MODEL')
    const routedVoice = voicePackRequest.voice ?? requestVoice
    const ttsModel = await deps.providerCatalogService.assertTtsModelEnabled(requestModel)
    if (!voicePackRequest.voicePackId && routedVoice)
      await deps.providerCatalogService.assertTtsVoiceEnabled(requestModel, routedVoice)

    // The catalog model owns the price. A Voice Pack bills at the multiplier of the model that it routes to.
    const costMultiplier = ttsModel.costMultiplier
    const billingUnits = Math.ceil(inputText.length * costMultiplier)

    logger.withFields({
      requestId,
      userId: input.userId,
      model: requestModel,
      inputChars: inputText.length,
      voice: requestVoice,
    }).log('tts speech request')

    try {
      await deps.speechBilling.assertCanAfford(input.userId, billingUnits)
    }
    catch (err) {
      if (!(err instanceof ApiError) || err.statusCode !== 402)
        throw err

      logger.withError(err).withFields({
        requestId,
        userId: input.userId,
        model: requestModel,
        trigger: analytics.trigger,
        source: analytics.source,
      }).warn('tts speech blocked by pre-flight balance check')

      if (analytics.trigger === 'auto')
        return new Response(null, { status: 204 })

      throw createPaymentRequiredError('Insufficient flux')
    }

    const ttsInput = {
      text: inputText,
      voice: routedVoice,
      speed: voicePackRequest.speed ?? (typeof input.body.speed === 'number' ? input.body.speed : undefined),
      responseFormat: typeof input.body.response_format === 'string' ? input.body.response_format : undefined,
      language,
      extraOptions: voicePackRequest.extraOptions,
    }

    const span = tracer.startSpan('llm.gateway.tts', {
      attributes: {
        [ATTR_GEN_AI_REQUEST_MODEL]: requestModel,
        [AIRI_ATTR_GEN_AI_OPERATION_KIND]: 'text_to_speech',
      },
    })

    const startedAt = Date.now()
    const routeCtx = { provider: 'unknown', triedUpstreams: 0, triedKeys: 0, lastStatus: null }
    // The session stays open until the upstream answers. The audio body streams after that without a slot.
    const releaseSession = deps.voiceUsage?.openSession({ kind: 'tts', model: requestModel, stream: false })
    let response: Response
    try {
      response = await context.with(trace.setSpan(context.active(), span), () =>
        deps.llmRouter.routeTts({
          modelName: requestModel,
          input: ttsInput,
          abortSignal: input.abortSignal,
        }, routeCtx))
    }
    catch (err) {
      releaseSession?.()
      const failure = routerFailure(err, input.abortSignal)
      span.setAttribute('http.response.status_code', failure.status)
      if (failure.status !== 499)
        span.setStatus({ code: SpanStatusCode.ERROR, message: failure.message })
      span.end()
      recordMetrics({
        durationMs: Date.now() - startedAt,
        fluxConsumed: 0,
        model: requestModel,
        provider: routeCtx.provider,
        status: failure.status,
      })
      throw err
    }

    releaseSession?.()
    const durationMs = Date.now() - startedAt
    span.setAttribute('http.response.status_code', response.status)

    if (!response.ok) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: `Gateway ${response.status}` })
      span.end()
      recordMetrics({ model: requestModel, status: response.status, provider: routeCtx.provider, durationMs, fluxConsumed: 0 })
      logger.withFields({ requestId, userId: input.userId, model: requestModel, status: response.status, durationMs })
        .warn('tts speech delivered with upstream error status')
      return new Response(response.body, {
        status: response.status,
        headers: buildSafeErrorResponseHeaders(response),
      })
    }

    // The upstream already synthesized the audio, so usage counts even when billing fails.
    void deps.voiceUsage?.recordUsage({
      kind: 'tts',
      provider: routeCtx.provider,
      model: requestModel,
      stream: false,
      chars: inputText.length,
      utf8Bytes: Buffer.byteLength(inputText, 'utf8'),
    })

    let fluxConsumed = 0
    try {
      const result = await deps.speechBilling.settle({
        userId: input.userId,
        units: billingUnits,
        costMultiplier,
        requestId,
        model: requestModel,
        turnId: analytics.turnId,
        provider: routeCtx.provider,
      })
      fluxConsumed = result.feeFlux
      span.setAttribute(AIRI_ATTR_BILLING_FLUX_CONSUMED, fluxConsumed)
    }
    catch (err) {
      throw err
    }
    finally {
      span.end()
    }

    recordMetrics({ model: requestModel, status: response.status, provider: routeCtx.provider, durationMs, fluxConsumed })

    logger.withFields({
      requestId,
      userId: input.userId,
      model: requestModel,
      status: response.status,
      durationMs,
      inputChars: inputText.length,
      fluxConsumed,
    }).log('tts speech delivered')

    return new Response(response.body, {
      status: response.status,
      headers: buildSafeResponseHeaders(response),
    })
  }

  function recordMetrics(input: {
    model: string
    status: number
    provider: string
    durationMs: number
    fluxConsumed: number
  }): void {
    const attrs: Attributes = {
      [ATTR_GEN_AI_REQUEST_MODEL]: input.model,
      [AIRI_ATTR_GEN_AI_OPERATION_KIND]: 'tts',
      [ATTR_GEN_AI_PROVIDER_NAME]: input.provider,
      'http.response.status_code': input.status,
    }
    if (input.status >= 400)
      attrs[ATTR_ERROR_TYPE] = String(input.status)
    deps.genAi?.operationDuration.record(input.durationMs / 1000, attrs)
    deps.genAi?.fluxConsumed.add(input.fluxConsumed, attrs)
  }

  return { handleSpeechRequest }
}

function ttsAnalyticsContext(body: Record<string, unknown>): TtsAnalyticsContext {
  const extraBody = asRecord(body.extra_body)
  const analytics = asRecord(extraBody?.airi_analytics)
  const trigger = analytics?.trigger === 'auto' ? 'auto' : 'manual'
  const rawSource = analytics?.source
  const source = rawSource === 'chat_auto_tts'
    || rawSource === 'manual_preview'
    || rawSource === 'settings_test'
    ? rawSource
    : 'audio.speech'
  const turnId = typeof analytics?.turn_id === 'string' ? analytics.turn_id : undefined
  return { trigger, source, turnId }
}

/**
 * Reads the language of the speech text from `extra_body.language`.
 *
 * AIRI extensions of the OpenAI speech body live in `extra_body`, as `voice_pack` and `airi_analytics` do.
 * An absent language returns `undefined`, so the provider reads the text as before. A malformed tag fails the request
 * before billing, because the caller sent a value that no adapter can map.
 */
function speechLanguage(body: Record<string, unknown>): string | undefined {
  const value = asRecord(body.extra_body)?.language
  if (value === undefined)
    return undefined

  const result = safeParse(speechLanguageSchema, value)
  if (!result.success) {
    throw createBadRequestError('extra_body.language must be a BCP 47 language tag, for example en-US', 'INVALID_SPEECH_LANGUAGE', {
      field: 'extra_body.language',
    })
  }
  return result.output
}

async function voicePackRequestOptions(
  body: Record<string, unknown>,
  context: {
    requestedModel: string
    voice?: string
    voicePackService: VoicePackService
  },
): Promise<{
  extraOptions: Record<string, unknown> | undefined
  voicePackId?: string
  model?: string
  voice?: string
  speed?: number
}> {
  const extraBody = asRecord(body.extra_body)
  const voicePackOptions = asRecord(extraBody?.voice_pack)
  const pitch = readOptionalNumber(voicePackOptions, 'pitch')
  const volume = readOptionalNumber(voicePackOptions, 'volume')
  const voicePack = await resolveVoicePackRequest(voicePackOptions, context)
  const extraOptions: Record<string, unknown> = {}
  const resolvedPitch = voicePack?.params.pitch ?? pitch
  const resolvedVolume = voicePack?.params.volume ?? volume
  if (resolvedPitch != null)
    extraOptions.pitch = resolvedPitch
  if (resolvedVolume != null)
    extraOptions.volume = resolvedVolume

  return {
    extraOptions: Object.keys(extraOptions).length > 0 ? extraOptions : undefined,
    voicePackId: voicePack?.id,
    model: voicePack?.ttsModelId,
    voice: voicePack?.upstreamVoiceId,
    speed: voicePack?.params.rate,
  }
}

async function resolveVoicePackRequest(
  voicePackOptions: Record<string, unknown> | undefined,
  context: {
    requestedModel: string
    voice?: string
    voicePackService: VoicePackService
  },
): Promise<Awaited<ReturnType<VoicePackService['findById']>> | null> {
  const packId = voicePackOptions?.pack_id
  const requestedVoice = context.voice?.trim()
  if (packId != null && (typeof packId !== 'string' || !packId.trim()))
    throw createBadRequestError('voice_pack.pack_id is required when Voice Pack billing metadata is provided', 'INVALID_VOICE_PACK')

  const pack = typeof packId === 'string'
    ? await context.voicePackService.findById(packId)
    : requestedVoice
      ? await context.voicePackService.findEnabledByVoiceId(requestedVoice)
      : null
  if (!pack && packId == null)
    return null

  if (!pack)
    throw createBadRequestError('Voice Pack not found', 'INVALID_VOICE_PACK', { packId })
  if (!pack.enabled)
    throw createBadRequestError('Voice Pack not found', 'INVALID_VOICE_PACK', { packId })

  return pack
}

function routerFailure(error: unknown, abortSignal?: AbortSignal): { status: number, reason: string, message: string } {
  // Classify caller disconnects as 499 so TTS failure alerts do not count
  // client-cancelled speech turns as upstream 502 outages.
  if (abortSignal?.aborted) {
    return {
      status: 499,
      reason: 'client_aborted',
      message: 'Client aborted TTS request',
    }
  }

  if (error instanceof ApiError) {
    return {
      status: error.statusCode,
      reason: error.errorCode,
      message: error.message,
    }
  }

  return {
    status: 502,
    reason: 'router_exhausted',
    message: 'TTS router exhausted or unknown model',
  }
}

function buildSafeResponseHeaders(response: Response): Headers {
  const headers = new Headers()
  response.headers.forEach((value, key) => {
    if (SAFE_RESPONSE_HEADERS.has(key.toLowerCase()))
      headers.set(key, value)
  })
  return headers
}

function buildSafeErrorResponseHeaders(response: Response): Headers {
  const headers = new Headers()
  response.headers.forEach((value, key) => {
    if (SAFE_ERROR_RESPONSE_HEADERS.has(key.toLowerCase()))
      headers.set(key, value)
  })
  return headers
}
