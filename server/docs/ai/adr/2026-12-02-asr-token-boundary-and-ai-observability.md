# ASR Token Boundary and AI Telemetry Completion Rules

Status: accepted

## Context

`POST /api/v1/audio/transcriptions/stream` had two observability gaps for Aliyun NLS and Model Studio Fun-ASR:

- The Aliyun NLS route returned HTTP `200` with `text/event-stream` headers before it called `createAliyunNlsToken()`. When token creation failed, HTTP telemetry recorded `200`, and clients saw a broken stream.
- Neither ASR session recorded `gen_ai.client.operation.duration` metrics. Streaming TTS WebSocket sessions only recorded duration on successful billing.
- Duration histograms declared `unit: 's'` without explicit boundaries. OpenTelemetry applied default millisecond boundaries (`[0, 5, 10, ...]`), which distorted sub-5-second P95 quantiles.
- Non-streaming TTS classified caller aborts (`AbortError`) as HTTP `502` instead of `499`.

The existing ADR `2026-11-22-official-asr-fun-asr-singapore.md` excluded Aliyun NLS adapter changes. This ADR documents the new token boundary and telemetry rules.

## Decision

- Acquire the Aliyun NLS token in `audio-transcription-stream/route.ts` before returning the SSE response.
  - When token acquisition fails, throw `createBadGatewayError` (HTTP `502`) and record `gen_ai.client.operation.duration` with `http.response.status_code = 502` and `error.type = 'token_error'`.
  - Pass the acquired `token` into `createAliyunNlsStreamResponse`. Keep the optional `createToken` fallback in the session module for direct callers and tests.
- Validate Aliyun NLS WebSocket server events with a Valibot schema in `audio-transcription-stream/session.ts` before dispatch. Ignore malformed frames and log a warning.
- Record `gen_ai.client.operation.duration` (`airi.gen_ai.operation.kind = 'asr'`) across both ASR providers through a shared `telemetry.ts` helper.
- Record `200` only after the provider sends its protocol completion event:
  - `TranscriptionCompleted` for Aliyun NLS
  - `task-finished` for DashScope Fun-ASR
  - `session.finished` for streaming TTS WebSocket
- When an upstream WebSocket closes before the completion event and the client did not cancel, record `502` with `error.type = 'upstream_closed_early'`, regardless of the WebSocket close code.
- In non-streaming TTS (`services/domain/openai-speech`), classify `abortSignal?.aborted` as `499` (`client_cancelled`) instead of `502`.
- Configure explicit second-scale `advice.explicitBucketBoundaries` on all GenAI and email duration histograms in `otel/index.ts`.

## Scope

- `POST /api/v1/audio/transcriptions/stream` route, Aliyun NLS session, and DashScope Fun-ASR session.
- Streaming TTS WebSocket session (`routes/audio-speech-ws/session.ts`).
- Non-streaming TTS service (`services/domain/openai-speech/index.ts`).
- API OpenTelemetry histogram definitions (`otel/index.ts`).

Non-goals:

- Token caching or cross-instance sharing for Aliyun NLS tokens.
- Billing changes for ASR or streaming TTS.
- Changes to the client SSE event format.

## Module dependencies

```mermaid
graph LR
  Client --> AsrRoute[audio-transcription-stream/route]
  AsrRoute --> NlsToken[createAliyunNlsToken]
  AsrRoute --> NlsSession[audio-transcription-stream/session]
  AsrRoute --> FunAsrSession[dashscope-fun-asr-session]
  AsrRoute --> AsrTelemetry[audio-transcription-stream/telemetry]
  NlsSession --> AsrTelemetry
  FunAsrSession --> AsrTelemetry
  AsrTelemetry --> Otel[otel GenAI metrics]
  TtsWs[audio-speech-ws/session] --> Otel
  TtsHttp[services/domain/openai-speech] --> Otel
```

## Affected files

```text
server/apps/api/src/
  app.ts                                                      injects genAi into ASR route
  otel/index.ts                                               second-scale histogram bucket boundaries
  otel/index.test.ts
  routes/audio-speech-ws/session.ts                           idempotent TTS WS metrics and completion check
  routes/audio-speech-ws/route.test.ts
  routes/audio-transcription-stream/route.ts                  pre-acquires NLS token and records route errors
  routes/audio-transcription-stream/route.test.ts
  routes/audio-transcription-stream/session.ts                Valibot event validation and completion check
  routes/audio-transcription-stream/session.test.ts
  routes/audio-transcription-stream/dashscope-fun-asr-session.ts  completion check and ASR telemetry
  routes/audio-transcription-stream/dashscope-fun-asr-session.test.ts
  routes/audio-transcription-stream/telemetry.ts              shared ASR operation duration and span helper
  services/domain/openai-speech/index.ts                      499 abort classification and error.type
  services/domain/openai-speech/index.test.ts
server/docs/ai/adr/2026-12-02-asr-token-boundary-and-ai-observability.md
```

## Sequence

```mermaid
sequenceDiagram
  participant Client
  participant Route as audio-transcription-stream/route
  participant NlsMeta as Aliyun NLS CreateToken
  participant Session as Aliyun NLS session
  participant Otel as OTel GenAI metrics

  Client->>Route: POST PCM stream
  Route->>NlsMeta: createAliyunNlsToken()
  alt token request fails
    NlsMeta-->>Route: error
    Route->>Otel: record 502 token_error
    Route-->>Client: HTTP 502 Bad Gateway
  else token request succeeds
    NlsMeta-->>Route: token
    Route->>Session: createAliyunNlsStreamResponse(token)
    Route-->>Client: HTTP 200 text/event-stream
    Session->>Session: validate upstream events with Valibot
    alt TranscriptionCompleted received
      Session->>Otel: record 200
    else upstream closes before TranscriptionCompleted
      Session->>Otel: record 502 upstream_closed_early
    end
  end
```

## Test plan

- Unit tests in `audio-transcription-stream/route.test.ts` verify that Aliyun NLS token errors return HTTP `502` and record `502` with `token_error`.
- Unit tests in `audio-transcription-stream/session.test.ts` verify Valibot rejection of malformed NLS events, `TaskFailed` recording, and `502` `upstream_closed_early` when upstream closes with code `1000` before `TranscriptionCompleted`.
- Unit tests in `audio-transcription-stream/dashscope-fun-asr-session.test.ts` verify `502` `upstream_closed_early` when Fun-ASR closes with code `1000` before `task-finished`.
- Unit tests in `audio-speech-ws/route.test.ts` verify `502` `upstream_closed_early` when upstream closes with code `1000` before `session.finished`.
- Unit tests in `services/domain/openai-speech/index.test.ts` verify `499` `client_cancelled` on caller abort.
- Unit tests in `otel/index.test.ts` verify explicit second-scale bucket boundaries on all duration histograms.
