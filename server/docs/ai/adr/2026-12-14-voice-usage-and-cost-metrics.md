# Voice Usage, Cost, and Session Metrics

Status: accepted

## Context

TTS and ASR already record duration, status, and time to first audio (`2026-12-02-asr-token-boundary-and-ai-observability.md`).
A Grafana voice dashboard also needs usage, upstream cost, and concurrency per provider. The API did not record these:

- `airi.billing.tts.chars` counts billed units after the price multiplier, and it has no provider label.
- ASR records no usage. The ADR `2026-11-22-official-asr-fun-asr-singapore.md` keeps ASR billing out of scope.
- No voice path records an upstream USD cost. Chat records `airi.gen_ai.client.cost` from the provider report, but TTS and ASR providers report no cost.
- No metric counts open TTS or ASR sessions. `airi.gen_ai.gateway.pool.inflight` covers only least-inflight TTS pools.
- Streaming TTS labelled the provider with the upstream host name, not the provider.

Grafana owns trend charts (`airi-deploy` ADR 0001). This ADR adds the series. The dashboard lives in `airi-deploy`.

## Decision

- Add `VoiceMetrics` to the OTel bundle:
  - `airi.voice.tts.input_chars` (`{char}`): raw input characters sent to a TTS provider.
  - `airi.voice.asr.audio_duration` (`s`): audio seconds sent to an ASR provider.
  - `airi.voice.sessions.active` (ObservableGauge, `{session}`): open sessions in this process. Dashboards use `sum()`.
- Usage series carry `gen_ai.provider.name`, `gen_ai.request.model`, `airi.gen_ai.operation.kind` (`tts` | `asr`), and `airi.gen_ai.stream`.
  The session gauge has no provider label, because a TTS request picks its provider while it routes.
- Record the estimated upstream cost on the existing `airi.gen_ai.client.cost` counter with the same labels.
  The cost is usage multiplied by the price in the new config entry `VOICE_COST_PRICING`.
  - The entry maps the metric model label to one price: `char` and `utf8_byte` in USD per million, `audio_hour` in USD per hour.
  - A model without a price records usage and no cost. An unreadable entry logs a warning and skips only the cost.
  - The entry never changes what users pay. Flux pricing stays in `FLUX_PER_1K_CHARS_TTS`.
- `VoiceUsageMeter` (`services/domain/voice-usage`) owns these series. `buildApp` creates one instance per process and passes it to every voice path.
- The meter tracks each pending cost lookup. Shutdown awaits `drainVoiceUsage()` before it stops Redis and Postgres, so the API keeps no untracked background work.
- Session lifetime per path:
  - HTTP TTS: from routing until the upstream answers. The audio body then streams without a slot.
  - Streaming TTS: from the accepted start frame until the WebSocket session closes.
  - ASR: from session creation until the session settles.
- Usage per path:
  - HTTP TTS: input characters and UTF-8 bytes after a successful upstream answer, also when billing fails.
  - Streaming TTS: the billed character count on `session.finished`, also when billing fails.
  - ASR: bytes sent upstream divided by 32000 (PCM16, 16 kHz, mono), on every outcome. The provider bills sent audio on every outcome.
- Streaming TTS takes the provider label from the model id prefix, for example `volcengine` from `volcengine/seed-tts-2.0`.

## Scope

- `server/apps/api` OTel bundle, config entry, voice paths, and the new meter.

Non-goals:

- Reconciling estimated cost with provider invoices. This is a later step that imports provider billing APIs.
- ASR billing for users.
- Changes to `airi.billing.tts.chars`. Existing billing panels keep their meaning.
- The Grafana dashboard and alert rules. They live in `airi-deploy`.

## Module dependencies

```mermaid
graph LR
  App[app.ts buildApp] --> Meter[services/domain/voice-usage VoiceUsageMeter]
  Meter --> ConfigKV[config-kv VOICE_COST_PRICING]
  Meter --> VoiceOtel[otel VoiceMetrics]
  Meter --> Cost[otel genAi.costUsd]
  TtsHttp[services/domain/openai-speech] --> Meter
  TtsWs[routes/audio-speech-ws/session] --> Meter
  AsrRoute[routes/audio-transcription-stream/route] --> AsrTelemetry[audio-transcription-stream/telemetry]
  AsrTelemetry --> Meter
```

## Affected files

```text
server/apps/api/src/
  app.ts                                                      creates the meter, passes it to voice routes, returns its drain
  server.ts                                                   drains pending voice cost lookups before stopping dependencies
  otel/index.ts                                               VoiceMetrics and primed counters
  utils/observability.ts                                      voice metric names
  services/adapters/config-kv/definitions.ts                  VOICE_COST_PRICING entry
  services/domain/voice-usage/index.ts                        VoiceUsageMeter, price schema, priceVoiceUsage
  services/domain/voice-usage/index.test.ts
  services/domain/openai-speech/index.ts                      HTTP TTS session and usage
  services/domain/openai-speech/index.test.ts
  routes/openai/v1/types.ts                                   voiceUsage dependency
  routes/openai/v1/operations/speech-generation/index.ts
  routes/audio-speech-ws/types.ts                             voiceUsage dependency
  routes/audio-speech-ws/session.ts                           streaming TTS session, usage, provider label
  routes/audio-speech-ws/route.test.ts
  routes/audio-transcription-stream/route.ts                  passes the meter to both ASR sessions
  routes/audio-transcription-stream/telemetry.ts              ASR session, audio byte count, usage on settle
  routes/audio-transcription-stream/session.ts                counts bytes sent to Aliyun NLS
  routes/audio-transcription-stream/dashscope-fun-asr-session.ts  counts bytes sent to Fun-ASR
  routes/audio-transcription-stream/dashscope-fun-asr-session.test.ts
server/docs/ai/adr/2026-12-14-voice-usage-and-cost-metrics.md
```

## Sequence

```mermaid
sequenceDiagram
  participant Client
  participant Session as ASR session
  participant Telemetry as ASR telemetry
  participant Meter as VoiceUsageMeter
  participant ConfigKV
  participant Otel

  Client->>Session: POST PCM stream
  Session->>Telemetry: createAsrSessionTelemetry()
  Telemetry->>Meter: openSession(asr, model)
  loop each upstream send
    Session->>Telemetry: addAudioBytes(n)
  end
  Session->>Telemetry: complete() or fail() or cancel()
  Telemetry->>Meter: release session
  Telemetry->>Meter: recordUsage(audioSeconds)
  Meter->>Otel: airi.voice.asr.audio_duration
  Meter->>ConfigKV: VOICE_COST_PRICING
  alt model has an audio_hour price
    Meter->>Otel: airi.gen_ai.client.cost
  end
```

## Test plan

- `services/domain/voice-usage/index.test.ts` covers each price unit, unit mismatches, session counts with idempotent release, cost labels, a missing price, an unreadable price entry, and empty usage.
- `services/domain/openai-speech/index.test.ts` covers HTTP TTS usage with UTF-8 bytes and session release on success and on a routing failure.
- `routes/audio-speech-ws/route.test.ts` covers the streaming TTS provider label, usage on `session.finished`, and one session release.
- `routes/audio-transcription-stream/dashscope-fun-asr-session.test.ts` covers audio seconds from sent bytes and one session release.
