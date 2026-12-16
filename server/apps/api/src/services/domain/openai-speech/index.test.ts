import type { GenAiMetrics } from '../../../otel'
import type { ConfigKVService } from '../../adapters/config-kv'
import type { SpeechBilling } from '../billing/speech-billing'
import type { LlmRouterService } from '../llm-router'
import type { ProviderCatalogService } from '../provider-catalog'
import type { VoicePackService } from '../voice-packs'

import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions'
import { describe, expect, it, vi } from 'vitest'

import { createOpenAiSpeechService } from './index'

function makeSpeechService(routeTts: LlmRouterService['routeTts']) {
  const releaseVoiceSession = vi.fn()
  const voiceUsage = {
    openSession: vi.fn(() => releaseVoiceSession),
    recordUsage: vi.fn(async () => {}),
  }
  const operationDurationRecord = vi.fn()
  const fluxConsumedAdd = vi.fn()
  const genAi = Object.assign({} as GenAiMetrics, {
    operationDuration: { record: operationDurationRecord },
    fluxConsumed: { add: fluxConsumedAdd },
  })

  const service = createOpenAiSpeechService({
    configKV: Object.assign({} as ConfigKVService, {
      getOrThrow: vi.fn(async () => 'stepfun/stepaudio-2.5-tts'),
    }),
    speechBilling: Object.assign({} as SpeechBilling, {
      assertCanAfford: vi.fn(async () => {}),
      settle: vi.fn(async () => ({ feeFlux: 0 })),
    }),
    llmRouter: Object.assign({} as LlmRouterService, {
      routeTts,
    }),
    voicePackService: Object.assign({} as VoicePackService, {
      findById: vi.fn(async () => null),
      findEnabledByVoiceId: vi.fn(async () => null),
    }),
    providerCatalogService: Object.assign({} as ProviderCatalogService, {
      assertTtsModelEnabled: vi.fn(async () => ({ costMultiplier: 1 })),
      assertTtsVoiceEnabled: vi.fn(async () => {}),
    }),
    genAi,
    voiceUsage: voiceUsage as never,
  })

  return { service, operationDurationRecord, voiceUsage, releaseVoiceSession }
}

describe('createOpenAiSpeechService telemetry', () => {
  // ROOT CAUSE:
  //
  // When a client cancelled a POST /api/v1/audio/speech turn, routeTts threw
  // the non-ApiError abort reason. routerFailure mapped every non-ApiError to
  // status 502, so aborted TTS turns polluted gen_ai.client.operation.duration
  // with thousands of false 502 failures.
  //
  // Fix: routerFailure inspects abortSignal?.aborted and records 499, matching
  // chat and responses client-disconnect classification.
  it('records status 499 instead of 502 when the caller aborts a TTS request', async () => {
    const controller = new AbortController()
    const { service, operationDurationRecord } = makeSpeechService(vi.fn(async (_req, ctx) => {
      if (ctx)
        ctx.provider = 'api.stepfun.ai'
      controller.abort(new DOMException('Client disconnected', 'AbortError'))
      throw controller.signal.reason
    }))

    await expect(service.handleSpeechRequest({
      userId: 'user-1',
      body: { model: 'stepfun/stepaudio-2.5-tts', input: 'hello', voice: 'cixingnansheng' },
      abortSignal: controller.signal,
    })).rejects.toBeDefined()

    expect(operationDurationRecord).toHaveBeenCalledTimes(1)
    expect(operationDurationRecord.mock.calls[0][1]).toMatchObject({
      'gen_ai.request.model': 'stepfun/stepaudio-2.5-tts',
      'gen_ai.provider.name': 'api.stepfun.ai',
      'airi.gen_ai.operation.kind': 'tts',
      'http.response.status_code': 499,
      [ATTR_ERROR_TYPE]: '499',
    })
  })

  it('records status 502 when routeTts throws a non-ApiError without client abort', async () => {
    const { service, operationDurationRecord } = makeSpeechService(vi.fn(async (_req, ctx) => {
      if (ctx)
        ctx.provider = 'api.stepfun.ai'
      throw new Error('upstream connection reset')
    }))

    await expect(service.handleSpeechRequest({
      userId: 'user-1',
      body: { model: 'stepfun/stepaudio-2.5-tts', input: 'hello', voice: 'cixingnansheng' },
    })).rejects.toThrow('upstream connection reset')

    expect(operationDurationRecord).toHaveBeenCalledTimes(1)
    expect(operationDurationRecord.mock.calls[0][1]).toMatchObject({
      'gen_ai.provider.name': 'api.stepfun.ai',
      'airi.gen_ai.operation.kind': 'tts',
      'http.response.status_code': 502,
      [ATTR_ERROR_TYPE]: '502',
    })
  })

  it('records raw characters and UTF-8 bytes after the upstream answers, and closes the session', async () => {
    const { service, voiceUsage, releaseVoiceSession } = makeSpeechService(vi.fn(async (_req, ctx) => {
      if (ctx)
        ctx.provider = 'api.stepfun.ai'
      return new Response('audio', { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    }))

    const response = await service.handleSpeechRequest({
      userId: 'user-1',
      body: { model: 'stepfun/stepaudio-2.5-tts', input: 'hi 你好', voice: 'cixingnansheng' },
    })

    expect(response.status).toBe(200)
    expect(voiceUsage.openSession).toHaveBeenCalledWith({ kind: 'tts', model: 'stepfun/stepaudio-2.5-tts', stream: false })
    expect(releaseVoiceSession).toHaveBeenCalledTimes(1)
    expect(voiceUsage.recordUsage).toHaveBeenCalledWith({
      kind: 'tts',
      provider: 'api.stepfun.ai',
      model: 'stepfun/stepaudio-2.5-tts',
      stream: false,
      chars: 5,
      utf8Bytes: 9,
    })
  })

  it('closes the session without usage when routing fails', async () => {
    const { service, voiceUsage, releaseVoiceSession } = makeSpeechService(vi.fn(async () => {
      throw new Error('upstream down')
    }))

    await expect(service.handleSpeechRequest({
      userId: 'user-1',
      body: { model: 'stepfun/stepaudio-2.5-tts', input: 'hello', voice: 'cixingnansheng' },
    })).rejects.toBeDefined()

    expect(releaseVoiceSession).toHaveBeenCalledTimes(1)
    expect(voiceUsage.recordUsage).not.toHaveBeenCalled()
  })
})
