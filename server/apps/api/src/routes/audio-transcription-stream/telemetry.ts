import type { Attributes } from '@opentelemetry/api'

import type { GenAiMetrics } from '../../otel'

import { SpanStatusCode, trace } from '@opentelemetry/api'
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions'
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
} from '@proj-airi/trace-kit/semconv'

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
 */
export function createAsrSessionTelemetry(input: {
  genAi?: AsrMetricsSink | null
  provider: AsrProvider
  model: string
}) {
  const startedAt = Date.now()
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
    complete: () => settle(200),
    cancel: () => settle(499, 'client_cancelled'),
    fail: (errorType: AsrErrorType, message?: string) => settle(502, errorType, message),
  }
}
