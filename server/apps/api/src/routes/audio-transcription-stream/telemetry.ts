import type { Attributes } from '@opentelemetry/api'

import type { GenAiMetrics } from '../../otel'
import type { VoiceUsageMeter } from '../../services/domain/voice-usage'

import { SpanStatusCode, trace } from '@opentelemetry/api'
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions'
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
} from '@proj-airi/trace-kit/semconv'

import { PCM16_16KHZ_MONO_BYTES_PER_SECOND } from '../../services/domain/voice-usage'
import { AIRI_ATTR_GEN_AI_OPERATION_KIND } from '../../utils/observability'

export type AsrProvider = 'aliyun-nls' | 'dashscope-fun-asr' | 'unknown'

export type AsrErrorType
  = | 'config_not_set'
    | 'token_error'
    | 'ws_error'
    | 'task_failed'
    | 'audio_read_failed'
    | 'upstream_closed_early'
    | 'client_cancelled'

export type AsrMetricsSink = Pick<GenAiMetrics, 'operationDuration'>

const tracer = trace.getTracer('audio-transcription-stream')

/**
 * Records a completed or failed ASR operation on the shared GenAI duration histogram.
 */
export function recordAsrOperation(
  genAi: AsrMetricsSink | null | undefined,
  input: {
    provider: AsrProvider
    model: string
    status: number
    durationMs: number
    errorType?: AsrErrorType
  },
): void {
  if (!genAi)
    return

  const attrs: Attributes = {
    [ATTR_GEN_AI_REQUEST_MODEL]: input.model,
    [ATTR_GEN_AI_PROVIDER_NAME]: input.provider,
    [AIRI_ATTR_GEN_AI_OPERATION_KIND]: 'asr',
    'http.response.status_code': input.status,
  }
  if (input.status >= 400)
    attrs[ATTR_ERROR_TYPE] = input.errorType ?? String(input.status)

  genAi.operationDuration.record(Math.max(0, input.durationMs) / 1000, attrs)
}

/**
 * Tracks one realtime ASR stream session and records its terminal status once.
 *
 * The session counts as open until it settles. On settle it also records the
 * audio seconds sent upstream, because the provider bills them on every outcome.
 */
export function createAsrSessionTelemetry(input: {
  genAi?: AsrMetricsSink | null
  voiceUsage?: VoiceUsageMeter | null
  provider: AsrProvider
  model: string
}) {
  const startedAt = Date.now()
  const releaseSession = input.voiceUsage?.openSession({ kind: 'asr', model: input.model, stream: true })
  let audioBytes = 0
  const span = tracer.startSpan('llm.gateway.asr', {
    attributes: {
      [ATTR_GEN_AI_REQUEST_MODEL]: input.model,
      [ATTR_GEN_AI_PROVIDER_NAME]: input.provider,
      [AIRI_ATTR_GEN_AI_OPERATION_KIND]: 'asr',
    },
  })
  let settled = false

  function settle(status: number, errorType?: AsrErrorType, errorMessage?: string): void {
    if (settled)
      return
    settled = true
    releaseSession?.()
    void input.voiceUsage?.recordUsage({
      kind: 'asr',
      provider: input.provider,
      model: input.model,
      stream: true,
      audioSeconds: audioBytes / PCM16_16KHZ_MONO_BYTES_PER_SECOND,
    })

    span.setAttribute('http.response.status_code', status)
    if (status >= 500)
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage ?? errorType ?? String(status) })
    span.end()

    recordAsrOperation(input.genAi, {
      provider: input.provider,
      model: input.model,
      status,
      durationMs: Date.now() - startedAt,
      errorType,
    })
  }

  return {
    /** Counts audio bytes sent to the provider. Call it after each successful upstream send. */
    addAudioBytes: (bytes: number) => {
      audioBytes += bytes
    },
    complete: () => settle(200),
    cancel: () => settle(499, 'client_cancelled'),
    fail: (errorType: AsrErrorType, message?: string) => settle(502, errorType, message),
  }
}
