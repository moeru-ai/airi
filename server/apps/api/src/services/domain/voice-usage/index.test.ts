import type { GenAiMetrics, VoiceMetrics } from '../../../otel'
import type { VoiceCostPrice } from './index'

import { describe, expect, it, vi } from 'vitest'

import { priceVoiceUsage, VoiceUsageMeter } from './index'

type ObserveFn = (value: number, attrs: Record<string, unknown>) => void

function makeMetrics() {
  let callback: ((result: { observe: ObserveFn }) => void) | undefined
  const ttsInputChars = { add: vi.fn() }
  const asrAudioDuration = { add: vi.fn() }
  const costUsd = { add: vi.fn() }
  const voice = {
    ttsInputChars,
    asrAudioDuration,
    sessionsActive: { addCallback: vi.fn((fn: typeof callback) => { callback = fn }) },
  } as unknown as VoiceMetrics
  return {
    voice,
    ttsInputChars,
    asrAudioDuration,
    costUsd,
    costCounter: costUsd as unknown as GenAiMetrics['costUsd'],
    collect: () => {
      const observe = vi.fn<ObserveFn>()
      callback?.({ observe })
      return observe.mock.calls.map(([value, attrs]) => ({ value, attrs }))
    },
  }
}

function makeConfigKV(pricing: Record<string, VoiceCostPrice> | Error) {
  return {
    getOptional: vi.fn(async () => {
      if (pricing instanceof Error)
        throw pricing
      return pricing
    }),
  } as never
}

describe('priceVoiceUsage', () => {
  it('prices TTS characters per million', () => {
    expect(priceVoiceUsage(
      { kind: 'tts', provider: 'azure', model: 'm', stream: false, chars: 2000 },
      { unit: 'char', usdPerMillion: 15 },
    )).toBeCloseTo(0.03)
  })

  it('prices TTS UTF-8 bytes when the byte count is known', () => {
    expect(priceVoiceUsage(
      { kind: 'tts', provider: 'fish-audio', model: 'm', stream: false, chars: 2, utf8Bytes: 6 },
      { unit: 'utf8_byte', usdPerMillion: 1_000_000 },
    )).toBe(6)
  })

  it('returns undefined for a byte price without a byte count', () => {
    expect(priceVoiceUsage(
      { kind: 'tts', provider: 'volcengine', model: 'm', stream: true, chars: 10 },
      { unit: 'utf8_byte', usdPerMillion: 15 },
    )).toBeUndefined()
  })

  it('prices ASR audio per hour and rejects an hourly price on TTS', () => {
    expect(priceVoiceUsage(
      { kind: 'asr', provider: 'aliyun-nls', model: 'm', stream: true, audioSeconds: 1800 },
      { unit: 'audio_hour', usdPerHour: 0.5 },
    )).toBe(0.25)
    expect(priceVoiceUsage(
      { kind: 'tts', provider: 'azure', model: 'm', stream: false, chars: 10 },
      { unit: 'audio_hour', usdPerHour: 0.5 },
    )).toBeUndefined()
  })
})

describe('voiceUsageMeter', () => {
  it('counts open sessions per kind, model, and stream, and keeps a closed series at 0', () => {
    const metrics = makeMetrics()
    const meter = new VoiceUsageMeter(makeConfigKV({}), metrics.voice, metrics.costCounter)

    const releaseA = meter.openSession({ kind: 'tts', model: 'tts-a', stream: false })
    const releaseB = meter.openSession({ kind: 'tts', model: 'tts-a', stream: false })
    const releaseAsr = meter.openSession({ kind: 'asr', model: 'asr-a', stream: true })

    expect(metrics.collect()).toEqual([
      { value: 2, attrs: { 'airi.gen_ai.operation.kind': 'tts', 'gen_ai.request.model': 'tts-a', 'airi.gen_ai.stream': false } },
      { value: 1, attrs: { 'airi.gen_ai.operation.kind': 'asr', 'gen_ai.request.model': 'asr-a', 'airi.gen_ai.stream': true } },
    ])

    releaseA()
    // A second call to the same release must not decrement again.
    releaseA()
    releaseAsr()
    expect(metrics.collect().map(sample => sample.value)).toEqual([1, 0])

    releaseB()
    expect(metrics.collect().map(sample => sample.value)).toEqual([0, 0])
  })

  it('records TTS characters and the estimated cost with provider labels', async () => {
    const metrics = makeMetrics()
    const meter = new VoiceUsageMeter(
      makeConfigKV({ 'tts-a': { unit: 'char', usdPerMillion: 10 } }),
      metrics.voice,
      metrics.costCounter,
    )

    await meter.recordUsage({ kind: 'tts', provider: 'azure', model: 'tts-a', stream: false, chars: 500 })

    const attrs = {
      'airi.gen_ai.operation.kind': 'tts',
      'gen_ai.provider.name': 'azure',
      'gen_ai.request.model': 'tts-a',
      'airi.gen_ai.stream': false,
    }
    expect(metrics.ttsInputChars.add).toHaveBeenCalledWith(500, attrs)
    expect(metrics.costUsd.add).toHaveBeenCalledWith(0.005, attrs)
    expect(metrics.asrAudioDuration.add).not.toHaveBeenCalled()
  })

  it('records ASR seconds without cost when the model has no price', async () => {
    const metrics = makeMetrics()
    const meter = new VoiceUsageMeter(makeConfigKV({}), metrics.voice, metrics.costCounter)

    await meter.recordUsage({ kind: 'asr', provider: 'dashscope-fun-asr', model: 'fun-asr-realtime', stream: true, audioSeconds: 12.5 })

    expect(metrics.asrAudioDuration.add).toHaveBeenCalledWith(12.5, expect.objectContaining({ 'gen_ai.provider.name': 'dashscope-fun-asr' }))
    expect(metrics.costUsd.add).not.toHaveBeenCalled()
  })

  it('keeps usage and skips cost when the price table cannot be read', async () => {
    const metrics = makeMetrics()
    const meter = new VoiceUsageMeter(makeConfigKV(new Error('CONFIG_INVALID')), metrics.voice, metrics.costCounter)

    await expect(meter.recordUsage({ kind: 'tts', provider: 'azure', model: 'tts-a', stream: false, chars: 10 })).resolves.toBeUndefined()

    expect(metrics.ttsInputChars.add).toHaveBeenCalledOnce()
    expect(metrics.costUsd.add).not.toHaveBeenCalled()
  })

  it('drains a pending cost lookup before shutdown continues', async () => {
    const metrics = makeMetrics()
    let resolvePricing: (value: Record<string, VoiceCostPrice>) => void = () => {}
    const configKV = {
      getOptional: vi.fn(() => new Promise<Record<string, VoiceCostPrice>>((resolve) => {
        resolvePricing = resolve
      })),
    } as never
    const meter = new VoiceUsageMeter(configKV, metrics.voice, metrics.costCounter)

    void meter.recordUsage({ kind: 'tts', provider: 'azure', model: 'tts-a', stream: false, chars: 1_000_000 })
    let drained = false
    const draining = meter.drain().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)

    resolvePricing({ 'tts-a': { unit: 'char', usdPerMillion: 4 } })
    await draining
    expect(metrics.costUsd.add).toHaveBeenCalledWith(4, expect.anything())
  })

  it('records nothing for empty usage', async () => {
    const metrics = makeMetrics()
    const configKV = makeConfigKV({ 'tts-a': { unit: 'char', usdPerMillion: 10 } })
    const meter = new VoiceUsageMeter(configKV, metrics.voice, metrics.costCounter)

    await meter.recordUsage({ kind: 'tts', provider: 'azure', model: 'tts-a', stream: false, chars: 0 })
    await meter.recordUsage({ kind: 'asr', provider: 'aliyun-nls', model: 'asr-a', stream: true, audioSeconds: 0 })

    expect(metrics.ttsInputChars.add).not.toHaveBeenCalled()
    expect(metrics.asrAudioDuration.add).not.toHaveBeenCalled()
    expect((configKV as { getOptional: ReturnType<typeof vi.fn> }).getOptional).not.toHaveBeenCalled()
  })
})
