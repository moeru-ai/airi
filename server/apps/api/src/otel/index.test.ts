import type { Env } from '../libs/env'

import { metrics } from '@opentelemetry/api'
import { DataPointType, MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics'
import {
  METRIC_GEN_AI_CLIENT_INFERENCE_DURATION,
  METRIC_GEN_AI_CLIENT_INFERENCE_TIME_TO_FIRST_CHUNK,
  METRIC_GEN_AI_CLIENT_OPERATION_DURATION,
} from '@proj-airi/trace-kit/semconv'
import { afterEach, describe, expect, it } from 'vitest'

import { METRIC_AIRI_EMAIL_DURATION } from '../utils/observability'
import { initOtel } from './index'

class TestMetricReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

describe('initOtel', () => {
  let provider: MeterProvider | undefined

  afterEach(async () => {
    metrics.disable()
    await provider?.shutdown()
    provider = undefined
  })

  it('exports second-scale histogram bucket boundaries for GenAI and email duration metrics', async () => {
    const reader = new TestMetricReader()
    provider = new MeterProvider({ readers: [reader] })
    metrics.setGlobalMeterProvider(provider)

    const otel = initOtel({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.example.com:4318',
      OTEL_SERVICE_NAME: 'server',
    } as Env)

    expect(otel).not.toBeNull()
    otel!.genAi.timeToFirstChunk.record(0.4)
    otel!.genAi.inferenceDuration.record(1.2)
    otel!.genAi.operationDuration.record(0.8)
    otel!.email.duration.record(0.3)

    const { resourceMetrics } = await reader.collect()
    const exported = resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
    const boundariesFor = (name: string) => {
      const metric = exported.find(item => item.descriptor.name === name)
      expect(metric?.dataPointType).toBe(DataPointType.HISTOGRAM)
      if (!metric || metric.dataPointType !== DataPointType.HISTOGRAM)
        return []
      return metric.dataPoints[0]?.value.buckets.boundaries ?? []
    }

    const ttfcBounds = boundariesFor(METRIC_GEN_AI_CLIENT_INFERENCE_TIME_TO_FIRST_CHUNK)
    const inferenceBounds = boundariesFor(METRIC_GEN_AI_CLIENT_INFERENCE_DURATION)
    const operationBounds = boundariesFor(METRIC_GEN_AI_CLIENT_OPERATION_DURATION)
    const emailBounds = boundariesFor(METRIC_AIRI_EMAIL_DURATION)

    expect(ttfcBounds[0]).toBeLessThan(1)
    expect(ttfcBounds).toContain(0.5)
    expect(ttfcBounds).toContain(1)
    expect(ttfcBounds).toContain(5)
    expect(inferenceBounds[0]).toBeLessThan(1)
    expect(operationBounds[0]).toBeLessThan(1)
    expect(emailBounds[0]).toBeLessThan(1)
  })
})
