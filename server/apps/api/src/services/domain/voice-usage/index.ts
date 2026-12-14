import type { Attributes } from '@opentelemetry/api'
import type { InferOutput } from 'valibot'

import type { GenAiMetrics, VoiceMetrics } from '../../../otel'
import type { ConfigKVService } from '../../adapters/config-kv'

import { useLogger } from '@guiiai/logg'
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
} from '@proj-airi/trace-kit/semconv'
import { finite, literal, minValue, number, object, pipe, variant } from 'valibot'

import {
  AIRI_ATTR_GEN_AI_OPERATION_KIND,
  AIRI_ATTR_GEN_AI_STREAM,
} from '../../../utils/observability'

const usdSchema = pipe(number(), finite(), minValue(0))

/**
 * Upstream price of one TTS or ASR model, in USD.
 *
 * - `char`: price per million input characters.
 * - `utf8_byte`: price per million UTF-8 bytes of input text. Fish Audio bills this way.
 * - `audio_hour`: price per hour of audio sent to the provider.
 */
export const voiceCostPriceSchema = variant('unit', [
  object({ unit: literal('char'), usdPerMillion: usdSchema }),
  object({ unit: literal('utf8_byte'), usdPerMillion: usdSchema }),
  object({ unit: literal('audio_hour'), usdPerHour: usdSchema }),
])
export type VoiceCostPrice = InferOutput<typeof voiceCostPriceSchema>

/** PCM16 mono at 16 kHz, the format that the Hearing worklet uploads to both ASR providers. */
export const PCM16_16KHZ_MONO_BYTES_PER_SECOND = 32_000

export type VoiceKind = 'tts' | 'asr'

export interface VoiceSessionLabels {
  kind: VoiceKind
  model: string
  stream: boolean
}

export type VoiceUsage
  = | { kind: 'tts', provider: string, model: string, stream: boolean, chars: number, utf8Bytes?: number }
    | { kind: 'asr', provider: string, model: string, stream: boolean, audioSeconds: number }

/**
 * Prices one usage record with the model's price.
 *
 * Returns:
 * - The cost in USD.
 * - `undefined` when the price unit does not match the usage, for example an
 *   `audio_hour` price on TTS, or a `utf8_byte` price when the byte count is unknown.
 */
export function priceVoiceUsage(usage: VoiceUsage, price: VoiceCostPrice): number | undefined {
  switch (price.unit) {
    case 'char':
      return usage.kind === 'tts' ? usage.chars / 1_000_000 * price.usdPerMillion : undefined
    case 'utf8_byte':
      return usage.kind === 'tts' && usage.utf8Bytes != null ? usage.utf8Bytes / 1_000_000 * price.usdPerMillion : undefined
    case 'audio_hour':
      return usage.kind === 'asr' ? usage.audioSeconds / 3600 * price.usdPerHour : undefined
  }
}

interface ActiveEntry {
  attrs: Attributes
  count: number
}

/**
 * Records upstream usage, estimated upstream cost, and open sessions for TTS and ASR.
 *
 * Use when:
 * - A TTS or ASR path sent work to a provider and needs Grafana usage and cost series.
 *
 * Expects:
 * - One instance per process. The constructor registers the only callback on
 *   `sessionsActive`, and a second instance double-counts.
 *
 * Returns:
 * - `openSession` gives an idempotent release function.
 * - `recordUsage` never throws. A missing or invalid price skips only the cost series.
 * - `drain` waits for every pending `recordUsage`. Shutdown calls it before it stops Redis and Postgres.
 */
export class VoiceUsageMeter {
  private readonly logger = useLogger('voice-usage').useGlobalConfig()
  private readonly active = new Map<string, ActiveEntry>()
  private readonly pending = new Set<Promise<void>>()

  constructor(
    private readonly configKV: Pick<ConfigKVService, 'getOptional'>,
    private readonly metrics?: VoiceMetrics | null,
    private readonly costUsd?: GenAiMetrics['costUsd'] | null,
  ) {
    // Entries stay at 0 after their last session closes. The series then
    // reports 0 instead of going stale, so a dashboard sum stays continuous.
    metrics?.sessionsActive.addCallback((result) => {
      for (const entry of this.active.values())
        result.observe(entry.count, entry.attrs)
    })
  }

  openSession(labels: VoiceSessionLabels): () => void {
    const key = `${labels.kind}|${labels.model}|${labels.stream}`
    let entry = this.active.get(key)
    if (!entry) {
      entry = {
        attrs: {
          [AIRI_ATTR_GEN_AI_OPERATION_KIND]: labels.kind,
          [ATTR_GEN_AI_REQUEST_MODEL]: labels.model,
          [AIRI_ATTR_GEN_AI_STREAM]: labels.stream,
        },
        count: 0,
      }
      this.active.set(key, entry)
    }
    entry.count += 1

    const opened = entry
    let released = false
    return () => {
      if (released)
        return
      released = true
      opened.count = Math.max(0, opened.count - 1)
    }
  }

  /** Records usage now and the cost after the price lookup. `drain` tracks the lookup. */
  recordUsage(usage: VoiceUsage): Promise<void> {
    const recording = this.record(usage).finally(() => {
      this.pending.delete(recording)
    })
    this.pending.add(recording)
    return recording
  }

  /** Waits for every pending usage record, including records that start while it waits. */
  async drain(): Promise<void> {
    while (this.pending.size > 0)
      await Promise.allSettled([...this.pending])
  }

  private async record(usage: VoiceUsage): Promise<void> {
    const attrs: Attributes = {
      [AIRI_ATTR_GEN_AI_OPERATION_KIND]: usage.kind,
      [ATTR_GEN_AI_PROVIDER_NAME]: usage.provider,
      [ATTR_GEN_AI_REQUEST_MODEL]: usage.model,
      [AIRI_ATTR_GEN_AI_STREAM]: usage.stream,
    }

    if (usage.kind === 'tts') {
      if (usage.chars <= 0)
        return
      this.metrics?.ttsInputChars.add(usage.chars, attrs)
    }
    else {
      if (usage.audioSeconds <= 0)
        return
      this.metrics?.asrAudioDuration.add(usage.audioSeconds, attrs)
    }

    if (!this.costUsd)
      return

    let price: VoiceCostPrice | undefined
    try {
      price = (await this.configKV.getOptional('VOICE_COST_PRICING'))?.[usage.model]
    }
    catch (error) {
      this.logger.withError(error).withFields({ model: usage.model }).warn('voice cost pricing unavailable, skipping cost')
      return
    }
    if (!price)
      return

    const costUsd = priceVoiceUsage(usage, price)
    if (costUsd == null) {
      this.logger.withFields({ model: usage.model, kind: usage.kind, unit: price.unit }).warn('voice cost price unit does not match the usage')
      return
    }
    if (costUsd > 0)
      this.costUsd.add(costUsd, attrs)
  }
}
