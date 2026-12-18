import type { Counter, Histogram, ObservableGauge } from '@opentelemetry/api'
// NOTICE:
// HTTP server metrics (request duration, active requests) are emitted by
// `@hono/otel`'s `httpInstrumentationMiddleware` registered in `app.ts`. It
// records the standard semconv names with the matched Hono route pattern,
// so we don't create those handles here. We keep the auto HttpInstrumentation
// for OUTBOUND requests only (LLM gateway, Stripe, Resend) — see
// `instrumentation.ts`.

import type { Env } from '../libs/env'

import { useLogger } from '@guiiai/logg'
import { metrics, trace } from '@opentelemetry/api'
import { logs, SeverityNumber } from '@opentelemetry/api-logs'
import {
  METRIC_GEN_AI_CLIENT_INFERENCE_DURATION,
  METRIC_GEN_AI_CLIENT_INFERENCE_TIME_TO_FIRST_CHUNK,
  METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_CACHE_READ_INPUT_TOKENS,
  METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_CACHE_WRITE_INPUT_TOKENS,
  METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_INPUT_TOKENS,
  METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_OUTPUT_TOKENS,
  METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_REASONING_OUTPUT_TOKENS,
  METRIC_GEN_AI_CLIENT_OPERATION_DURATION,
} from '@proj-airi/trace-kit/semconv'

import {
  METRIC_AIRI_DB_POOL_CONNECTIONS,
  METRIC_AIRI_EMAIL_DURATION,
  METRIC_AIRI_EMAIL_FAILURES,
  METRIC_AIRI_EMAIL_SEND,
  METRIC_AIRI_FLUX_CREDITED,
  METRIC_AIRI_FLUX_UNBILLED,
  METRIC_AIRI_GEN_AI_CLIENT_COST,
  METRIC_AIRI_GEN_AI_GATEWAY_CONFIG_INVALID_HMAC,
  METRIC_AIRI_GEN_AI_GATEWAY_CONFIG_RELOAD,
  METRIC_AIRI_GEN_AI_GATEWAY_DECRYPT_FAILURES,
  METRIC_AIRI_GEN_AI_GATEWAY_FALLBACK_COUNT,
  METRIC_AIRI_GEN_AI_GATEWAY_KEY_EXHAUSTED_COUNT,
  METRIC_AIRI_GEN_AI_GATEWAY_POOL_INFLIGHT,
  METRIC_AIRI_GEN_AI_GATEWAY_POOL_SATURATION_MARKED,
  METRIC_AIRI_GEN_AI_GATEWAY_POOL_SLOT_REJECTED,
  METRIC_AIRI_GEN_AI_GATEWAY_SAME_STATUS_EXHAUSTION,
  METRIC_AIRI_GEN_AI_GATEWAY_SUBSCRIBER_STATE,
  METRIC_AIRI_GEN_AI_GATEWAY_UPSTREAM_ERRORS,
  METRIC_AIRI_GEN_AI_STREAM_INTERRUPTED,
  METRIC_AIRI_OBSERVABILITY_READ_ERRORS,
  METRIC_AIRI_RATE_LIMIT_BLOCKED,
  METRIC_AIRI_STRIPE_REVENUE,
  METRIC_AIRI_SYNC_DURATION,
  METRIC_AIRI_SYNC_FEED_ITEMS,
  METRIC_AIRI_SYNC_FEED_LAG,
  METRIC_AIRI_SYNC_REQUESTS,
  METRIC_AIRI_TTS_CHARS,
  METRIC_AIRI_TTS_PREFLIGHT_REJECTIONS,
  METRIC_AIRI_VOICE_ASR_AUDIO_DURATION,
  METRIC_AIRI_VOICE_SESSIONS_ACTIVE,
  METRIC_AIRI_VOICE_TTS_INPUT_CHARS,
  METRIC_AUTH_ATTEMPTS,
  METRIC_AUTH_FAILURES,
  METRIC_CHARACTER_CREATED,
  METRIC_CHARACTER_DELETED,
  METRIC_CHARACTER_ENGAGEMENT,
  METRIC_CHAT_MESSAGES,
  METRIC_FLUX_CONSUMED,
  METRIC_FLUX_INSUFFICIENT_BALANCE,
  METRIC_STRIPE_CHECKOUT_COMPLETED,
  METRIC_STRIPE_CHECKOUT_CREATED,
  METRIC_STRIPE_EVENTS,
  METRIC_USER_LOGIN,
  METRIC_USER_REGISTERED,
  METRIC_WS_CONNECTIONS_ACTIVE,
  METRIC_WS_MESSAGES_RECEIVED,
  METRIC_WS_MESSAGES_SENT,
  METRIC_WS_USERS_ONLINE,
} from '../utils/observability'

const logger = useLogger('otel')

export interface AuthMetrics {
  attempts: Counter
  failures: Counter
  userRegistered: Counter
  userLogin: Counter
}

export interface EngagementMetrics {
  chatMessages: Counter
  characterCreated: Counter
  characterDeleted: Counter
  characterEngagement: Counter
  /**
   * Pull-based gauge for active WebSocket connections.
   *
   * Use when:
   * - Querying current concurrent WS connections in Grafana / alerts.
   *
   * Why ObservableGauge instead of UpDownCounter:
   * - UpDownCounter is delta-based (+1 / -1) and drifts when disconnect
   *   handlers miss (process crash, SIGKILL, TCP RST, network blackhole).
   * - ObservableGauge runs a callback at every export interval and reports
   *   the live registry size, so a missed -1 self-corrects on the next
   *   scrape instead of leaking forever.
   *
   * Expects:
   * - Caller (`createChatWsRuntime`) registers exactly one callback via
   *   `addCallback`. Multiple callbacks would double-count.
   */
  wsConnectionsActive: ObservableGauge
  /**
   * Cluster-wide distinct users with at least one active chat WebSocket.
   *
   * The callback reads Redis Pub/Sub channels, where each authenticated user
   * owns one `user:<id>:chat:broadcast` channel regardless of how many tabs or
   * server replicas are connected. Every replica therefore reports the same
   * global value; dashboards MUST aggregate it with `max()`/`avg()`, not
   * `sum()`.
   */
  wsUsersOnline: ObservableGauge
  wsMessagesSent: Counter
  wsMessagesReceived: Counter
}

export interface RevenueMetrics {
  stripeCheckoutCreated: Counter
  stripeCheckoutCompleted: Counter
  stripeEvents: Counter
  stripeRevenue: Counter
  fluxInsufficientBalance: Counter
  fluxCredited: Counter
  /**
   * Flux value that the LLM proxy could not collect from the user. Fires from
   * both the streaming and non-streaming completion paths.
   *
   * Use when:
   * - Tracking real revenue leak in the LLM proxy.
   *
   * Labels (`reason`):
   * - `debit_failed` — fee posting failed (DB error, or `balance <= 0`
   *   after a race lost). Counter records the *full* requested amount.
   * - `partial_debit_drained` — user had `0 < balance < requested`, so we
   *   drained the balance to zero and charged what we could. Counter records
   *   `requested - charged` (the unbilled remainder only).
   *
   * Why this needs its own metric:
   * - The streaming response is already sent (HTTP 200, tokens delivered) by
   *   the time we discover we can't collect in full. DB latency / HTTP 5xx
   *   alerts do NOT fire on this path — the failure is silent at the
   *   transport layer. This counter is the only signal that ties Flux value
   *   owed to a missed debit.
   * - Recommended alert: `increase(airi_billing_flux_unbilled_total[5m]) > 0`
   *   pages on-call immediately on any sustained leak.
   */
  fluxUnbilled: Counter
  ttsChars: Counter
  ttsPreflightRejections: Counter
}

export interface GenAiMetrics {
  /** TTS and ASR operation duration. Chat and Responses use `inferenceDuration`. */
  operationDuration: Histogram
  inferenceDuration: Histogram
  timeToFirstChunk: Histogram
  inputTokens: Counter
  outputTokens: Counter
  cacheReadInputTokens: Counter
  cacheWriteInputTokens: Counter
  reasoningOutputTokens: Counter
  costUsd: Counter
  fluxConsumed: Counter
  streamInterrupted: Counter
}

export interface GatewayMetrics {
  /**
   * Per-attempt fallback event. Increments once per failing key try when the
   * router moves on to the next key/upstream. Recommended labels:
   * `provider`, `from_key`, `reason`.
   */
  fallbackCount: Counter
  /**
   * Upstream error responses received during fallback iteration. Recommended
   * labels: `provider`, `status_code`.
   */
  upstreamErrors: Counter
  /**
   * The configured route exhausted every allowed key and upstream in one
   * request. The user gets a 5xx. Primary alert source for user-facing
   * degradation. Recommended labels: `provider`, `status_code`, `surface`.
   *
   * Recommended alert:
   *   Filter to operational status codes before paging on this metric.
   */
  keyExhaustedCount: Counter
  /**
   * All keys in one request failed with the *same* upstream status code.
   * Strong signal of account-level (shared-backend) rate limiting that
   * per-key fallback cannot recover from — see plan D33 risk-acceptance
   * and the adversarial finding ADV-PLAN-006.
   * Recommended labels: `provider`, `status_code`.
   *
   * Recommended alert:
   *   `rate(airi_gen_ai_gateway_same_status_exhaustion_total[15m]) / rate(...request_count[15m]) > 0.05`
   */
  sameStatusExhaustion: Counter
  /**
   * Local in-memory configKV cache reloaded (router config). Labels: `source`
   * (`pubsub` | `ttl` | `manual`), `service_instance_id`.
   */
  configReload: Counter
  /**
   * Envelope-crypto decryption auth-tag failures. Any >0 sample indicates
   * config corruption or a master-key rotation misstep — investigate.
   * Recommended labels: `provider`, `key_entry_id`.
   */
  decryptFailures: Counter
  /**
   * Pub/Sub subscriber lifecycle transitions (`subscribed` |
   * `reconnecting` | `error` | `closed`). Watch for sustained
   * `reconnecting` — the TTL self-heal stops being ≤5s once the subscriber
   * is dead.
   */
  subscriberState: Counter
  /**
   * Pub/Sub invalidation messages dropped because the HMAC did not verify.
   * >0 = forged or replayed message — investigate Redis access boundary.
   */
  configInvalidHmac: Counter
  /**
   * Capacity-aware TTS routing skipped a pool because its app_id was already at
   * the concurrency cap (the pre-read said free but the atomic acquire lost the
   * race, or every pool was full). Labels: `provider`, `app_id`.
   *
   * Recommended alert: sustained rate relative to TTS request volume means the
   *pool is undersized — add app_ids or raise the cap.
   */
  poolSlotRejected: Counter
  /**
   * Apool was circuit-broken after exhausting with a 429 (app_id concurrency
   * exceeded upstream-side). Labels: `provider`, `app_id`. A pool with a high
   * mark rate is being driven past its real upstream limit.
   */
  poolSaturationMarked: Counter
  /**
   * Cluster-wide gauge of current in-flight requests per pool, sourced from
   * Redis. Label: `app_id`. Every replica reports the same value — dashboards
   * MUST aggregate with `avg()`, NOT `sum()` (see observability-conventions.md).
   */
  poolInflight: ObservableGauge
}

export interface EmailMetrics {
  send: Counter
  failures: Counter
  duration: Histogram
}

export interface RateLimitMetrics {
  blocked: Counter
}

/**
 * The account sync. See `services/domain/sync-observability.ts` for the labels.
 *
 * Labels never hold a user, chat, or item id, and never hold content.
 */
export interface SyncMetrics {
  /** Requests of the sync routes. Labels: kind, direction, app surface, outcome, `error.type` (HTTP status). */
  requests: Counter
  /** Server time of a sync request in seconds. Same labels without `error.type`. */
  duration: Histogram
  /** Changes of the account after the cursor of a feed read. Labels: app surface, read start (`initial` | `incremental`). */
  feedLag: Histogram
  /** Items that a feed page returned. Labels: category, app surface. */
  feedItems: Counter
}

export interface ObservabilityMetrics {
  /**
   * Counts failures inside metric-pipeline callbacks (for example, a Redis-
   * backed ObservableGauge that could not refresh). Use for self-monitoring —
   * when this is rising, treat the affected gauge's value as potentially
   * stale.
   *
   * Labels: `metric` (the failing gauge's logical name).
   */
  metricReadErrors: Counter
}

export interface DatabaseMetrics {
  /**
   * Per-process pg pool counts. Labels: `pool_state` (`max`, `total`, `used`,
   * `idle`, `waiting`). Use `used / max` for capacity and `waiting > 0` for
   * saturation. Do not use `used / (used + idle)` as a capacity ratio.
   */
  poolConnections: ObservableGauge
}

/**
 * Upstream usage and live sessions for TTS and ASR.
 *
 * Labels: `gen_ai.provider.name`, `gen_ai.request.model`,
 * `airi.gen_ai.operation.kind` (`tts` | `asr`), and `airi.gen_ai.stream`.
 * `sessionsActive` has no provider label, because a TTS request picks its
 * provider while it routes.
 */
export interface VoiceMetrics {
  /** Raw input characters sent to a TTS provider, before the price multiplier. */
  ttsInputChars: Counter
  /** Audio seconds sent to an ASR provider. */
  asrAudioDuration: Counter
  /**
   * Open TTS and ASR sessions in this process. `VoiceUsageMeter` registers the
   * only callback. Each replica reports its own count, so dashboards use `sum()`.
   */
  sessionsActive: ObservableGauge
}

export interface OtelInstance {
  auth: AuthMetrics
  engagement: EngagementMetrics
  revenue: RevenueMetrics
  genAi: GenAiMetrics
  voice: VoiceMetrics
  gateway: GatewayMetrics
  database: DatabaseMetrics
  email: EmailMetrics
  rateLimit: RateLimitMetrics
  observability: ObservabilityMetrics
  sync: SyncMetrics
}

/**
 * Build the structured metric-handle bundle used across the app.
 *
 * Use when:
 * - DI assembly in `server/apps/api/src/app.ts`. Returns `null` when OTel is
 *   disabled (no OTLP endpoint), so callers can skip wiring `metrics?.…`.
 *
 * Expects:
 * - `instrumentation.ts` has already started NodeSDK (loaded via
 *   `tsx --import ./instrumentation.ts`). This function does NOT start the
 *   SDK — it only consumes the global MeterProvider that the preload set up.
 *   Calling it before the preload runs would yield NoopMeter for everything.
 *
 * Returns:
 * - Metric bundle with primed counters (so low-traffic series show up in
 *   Prometheus from boot), or `null` when OTel is disabled.
 */
export function initOtel(env: Env): OtelInstance | null {
  if (!env.OTEL_EXPORTER_OTLP_ENDPOINT) {
    logger.log('OpenTelemetry disabled (set OTEL_EXPORTER_OTLP_ENDPOINT to enable)')
    return null
  }

  const meter = metrics.getMeter(env.OTEL_SERVICE_NAME)

  // Auth & User metrics
  const auth: AuthMetrics = {
    attempts: meter.createCounter(METRIC_AUTH_ATTEMPTS, {
      description: 'Number of authentication attempts',
    }),
    failures: meter.createCounter(METRIC_AUTH_FAILURES, {
      description: 'Number of failed authentication attempts',
    }),
    userRegistered: meter.createCounter(METRIC_USER_REGISTERED, {
      description: 'Number of new user registrations',
    }),
    userLogin: meter.createCounter(METRIC_USER_LOGIN, {
      description: 'Number of user sign-ins',
    }),
  }

  // Engagement metrics
  const engagement: EngagementMetrics = {
    chatMessages: meter.createCounter(METRIC_CHAT_MESSAGES, {
      description: 'Number of chat messages written or pulled',
    }),
    characterCreated: meter.createCounter(METRIC_CHARACTER_CREATED, {
      description: 'Number of characters created',
    }),
    characterDeleted: meter.createCounter(METRIC_CHARACTER_DELETED, {
      description: 'Number of characters deleted',
    }),
    characterEngagement: meter.createCounter(METRIC_CHARACTER_ENGAGEMENT, {
      description: 'Number of character engagement actions (like/bookmark)',
    }),
    wsConnectionsActive: meter.createObservableGauge(METRIC_WS_CONNECTIONS_ACTIVE, {
      description: 'Active WebSocket connections (live registry size, scraped per export interval)',
    }),
    wsUsersOnline: meter.createObservableGauge(METRIC_WS_USERS_ONLINE, {
      description: 'Cluster-wide distinct users with an active chat WebSocket, sourced from unique Redis Pub/Sub channels',
    }),
    wsMessagesSent: meter.createCounter(METRIC_WS_MESSAGES_SENT, {
      description: 'Messages sent via WebSocket',
    }),
    wsMessagesReceived: meter.createCounter(METRIC_WS_MESSAGES_RECEIVED, {
      description: 'Messages received via WebSocket',
    }),
  }

  // Revenue metrics
  const revenue: RevenueMetrics = {
    stripeCheckoutCreated: meter.createCounter(METRIC_STRIPE_CHECKOUT_CREATED, {
      description: 'Number of Stripe checkout sessions created',
    }),
    stripeCheckoutCompleted: meter.createCounter(METRIC_STRIPE_CHECKOUT_COMPLETED, {
      description: 'Number of Stripe checkout sessions completed',
    }),
    stripeEvents: meter.createCounter(METRIC_STRIPE_EVENTS, {
      description: 'Number of Stripe webhook events processed',
    }),
    stripeRevenue: meter.createCounter(METRIC_AIRI_STRIPE_REVENUE, {
      description: 'Stripe revenue in smallest currency unit (e.g. cents)',
      unit: 'minor_unit',
    }),
    fluxInsufficientBalance: meter.createCounter(METRIC_FLUX_INSUFFICIENT_BALANCE, {
      description: 'Number of insufficient flux balance errors',
    }),
    fluxCredited: meter.createCounter(METRIC_AIRI_FLUX_CREDITED, {
      description: 'Total flux credited to user balances, by source',
    }),
    fluxUnbilled: meter.createCounter(METRIC_AIRI_FLUX_UNBILLED, {
      description: 'Flux owed but unbilled (post-stream debit failed). Real revenue leak.',
    }),
    ttsChars: meter.createCounter(METRIC_AIRI_TTS_CHARS, {
      description: 'TTS input characters processed (billing base unit)',
    }),
    ttsPreflightRejections: meter.createCounter(METRIC_AIRI_TTS_PREFLIGHT_REJECTIONS, {
      description: 'Speech admission rejections against confirmed outstanding fees',
    }),
  }

  // Explicit second-scale boundaries keep Prometheus P95 interpolation accurate.
  // Without advice, @opentelemetry/sdk-metrics falls back to millisecond defaults
  // (0, 5, 10, 25, ...), which puts every sub-5s sample in one bucket.
  const genAiDurationBoundariesSeconds = [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 8, 12, 20, 30, 60, 120]
  const genAiTtfcBoundariesSeconds = [0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 8, 12, 20, 30]
  const emailDurationBoundariesSeconds = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]

  // GenAI metrics (semconv: gen_ai.client.*)
  const genAi: GenAiMetrics = {
    operationDuration: meter.createHistogram(METRIC_GEN_AI_CLIENT_OPERATION_DURATION, {
      description: 'GenAI client operation duration (TTS and ASR)',
      unit: 's',
      advice: { explicitBucketBoundaries: genAiDurationBoundariesSeconds },
    }),
    inferenceDuration: meter.createHistogram(METRIC_GEN_AI_CLIENT_INFERENCE_DURATION, {
      description: 'GenAI client inference duration (chat and responses)',
      unit: 's',
      advice: { explicitBucketBoundaries: genAiDurationBoundariesSeconds },
    }),
    timeToFirstChunk: meter.createHistogram(METRIC_GEN_AI_CLIENT_INFERENCE_TIME_TO_FIRST_CHUNK, {
      description: 'Time from request start to the first chunk of a streaming response',
      unit: 's',
      advice: { explicitBucketBoundaries: genAiTtfcBoundariesSeconds },
    }),
    inputTokens: meter.createCounter(METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_INPUT_TOKENS, {
      description: 'Input (prompt) tokens, including cached tokens',
      unit: '{token}',
    }),
    outputTokens: meter.createCounter(METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_OUTPUT_TOKENS, {
      description: 'Output (completion) tokens, including reasoning tokens',
      unit: '{token}',
    }),
    cacheReadInputTokens: meter.createCounter(METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_CACHE_READ_INPUT_TOKENS, {
      description: 'Input tokens served from a provider-managed cache',
      unit: '{token}',
    }),
    cacheWriteInputTokens: meter.createCounter(METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_CACHE_WRITE_INPUT_TOKENS, {
      description: 'Input tokens written to a provider-managed cache',
      unit: '{token}',
    }),
    reasoningOutputTokens: meter.createCounter(METRIC_GEN_AI_CLIENT_INFERENCE_USAGE_REASONING_OUTPUT_TOKENS, {
      description: 'Output tokens used for reasoning',
      unit: '{token}',
    }),
    costUsd: meter.createCounter(METRIC_AIRI_GEN_AI_CLIENT_COST, {
      description: 'Upstream cost in USD. Chat uses the provider report. TTS and ASR use the voice price table',
      unit: '{USD}',
    }),
    fluxConsumed: meter.createCounter(METRIC_FLUX_CONSUMED, {
      description: 'Total flux consumed',
    }),
    streamInterrupted: meter.createCounter(METRIC_AIRI_GEN_AI_STREAM_INTERRUPTED, {
      description: 'Streaming responses interrupted before completion',
    }),
  }

  const voice: VoiceMetrics = {
    ttsInputChars: meter.createCounter(METRIC_AIRI_VOICE_TTS_INPUT_CHARS, {
      description: 'Raw input characters sent to a TTS provider',
      unit: '{char}',
    }),
    asrAudioDuration: meter.createCounter(METRIC_AIRI_VOICE_ASR_AUDIO_DURATION, {
      description: 'Audio seconds sent to an ASR provider',
      unit: 's',
    }),
    sessionsActive: meter.createObservableGauge(METRIC_AIRI_VOICE_SESSIONS_ACTIVE, {
      description: 'Open TTS and ASR sessions in this process',
      unit: '{session}',
    }),
  }

  // Router gateway metrics (in-process LLM/TTS routing — KTD-3).
  // Every counter alerts on a different failure shape; see metric-handle JSDoc
  // on GatewayMetrics for the recommended PromQL.
  const gateway: GatewayMetrics = {
    fallbackCount: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_FALLBACK_COUNT, {
      description: 'Per-attempt fallback events in the in-process LLM/TTS router',
    }),
    upstreamErrors: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_UPSTREAM_ERRORS, {
      description: 'Upstream error responses received during fallback iteration',
    }),
    keyExhaustedCount: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_KEY_EXHAUSTED_COUNT, {
      description: 'All keys (across all upstreams) failed in a single request — primary user-facing alert',
    }),
    sameStatusExhaustion: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_SAME_STATUS_EXHAUSTION, {
      description: 'All keys in one request failed with the same upstream status (account-level rate-limit signal)',
    }),
    configReload: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_CONFIG_RELOAD, {
      description: 'Local in-memory router config cache reloaded (by source: pubsub / ttl / manual)',
    }),
    decryptFailures: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_DECRYPT_FAILURES, {
      description: 'Envelope-crypto decryption auth-tag failures (config corruption or rotation misstep)',
    }),
    subscriberState: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_SUBSCRIBER_STATE, {
      description: 'Pub/Sub subscriber lifecycle state transitions',
    }),
    configInvalidHmac: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_CONFIG_INVALID_HMAC, {
      description: 'Pub/Sub invalidation messages dropped due to HMAC mismatch (forged or replayed)',
    }),
    poolSlotRejected: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_POOL_SLOT_REJECTED, {
      description: 'Capacity-aware TTS routing skipped a pool already at its app_id concurrency cap',
    }),
    poolSaturationMarked: meter.createCounter(METRIC_AIRI_GEN_AI_GATEWAY_POOL_SATURATION_MARKED, {
      description: 'TTSpool circuit-broken after exhausting with a 429 (app_id concurrency exceeded)',
    }),
    poolInflight: meter.createObservableGauge(METRIC_AIRI_GEN_AI_GATEWAY_POOL_INFLIGHT, {
      description: 'In-flight TTS requests per pool sourced from Redis (cluster-wide; dashboard must use avg(), not sum())',
    }),
  }

  const email: EmailMetrics = {
    send: meter.createCounter(METRIC_AIRI_EMAIL_SEND, {
      description: 'Transactional emails accepted by Resend',
    }),
    failures: meter.createCounter(METRIC_AIRI_EMAIL_FAILURES, {
      description: 'Transactional email send failures',
    }),
    duration: meter.createHistogram(METRIC_AIRI_EMAIL_DURATION, {
      description: 'Email provider call duration',
      unit: 's',
      advice: { explicitBucketBoundaries: emailDurationBoundariesSeconds },
    }),
  }

  const rateLimit: RateLimitMetrics = {
    blocked: meter.createCounter(METRIC_AIRI_RATE_LIMIT_BLOCKED, {
      description: 'Requests blocked by rate limiter',
    }),
  }

  const observability: ObservabilityMetrics = {
    metricReadErrors: meter.createCounter(METRIC_AIRI_OBSERVABILITY_READ_ERRORS, {
      description: 'Failures reading metric values inside gauge callbacks',
    }),
  }

  const sync: SyncMetrics = {
    requests: meter.createCounter(METRIC_AIRI_SYNC_REQUESTS, {
      description: 'Requests of the account sync routes by kind, direction, app surface, and outcome',
    }),
    duration: meter.createHistogram(METRIC_AIRI_SYNC_DURATION, {
      description: 'Server time of an account sync request',
      unit: 's',
      advice: { explicitBucketBoundaries: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30] },
    }),
    feedLag: meter.createHistogram(METRIC_AIRI_SYNC_FEED_LAG, {
      description: 'Changes of the account after the cursor that a device sent to the change feed',
      unit: '{change}',
      advice: { explicitBucketBoundaries: [0, 1, 10, 50, 100, 500, 1000, 5000, 10000, 50000, 100000] },
    }),
    feedItems: meter.createCounter(METRIC_AIRI_SYNC_FEED_ITEMS, {
      description: 'Items that change feed pages returned, by category',
    }),
  }

  const database: DatabaseMetrics = {
    poolConnections: meter.createObservableGauge(METRIC_AIRI_DB_POOL_CONNECTIONS, {
      description: 'Local pg pool connections by capacity, use, idle, and waiting state',
    }),
  }

  // NOTICE:
  // OTel SDK only emits a Counter time series after .add() runs the first time.
  // Without this priming step, low-traffic counters (auth_failures_total,
  // stripe_*_total, payment_failed, ...) never appear in Prometheus / Grafana
  // until an event happens — making panels look broken on fresh deploys and
  // making absence-based alerts impossible to author. add(0) registers the
  // series with a baseline of 0 without distorting any rates.
  // Removal condition: OTel SDK changes default to register Counters at create
  // time (https://github.com/open-telemetry/opentelemetry-specification/issues/2298).
  const counters = [
    auth.attempts,
    auth.failures,
    auth.userRegistered,
    auth.userLogin,
    engagement.chatMessages,
    engagement.characterCreated,
    engagement.characterDeleted,
    engagement.characterEngagement,
    engagement.wsMessagesSent,
    engagement.wsMessagesReceived,
    revenue.stripeCheckoutCreated,
    revenue.stripeCheckoutCompleted,
    revenue.stripeEvents,
    revenue.stripeRevenue,
    revenue.fluxInsufficientBalance,
    revenue.fluxCredited,
    revenue.fluxUnbilled,
    revenue.ttsChars,
    revenue.ttsPreflightRejections,
    genAi.inputTokens,
    genAi.outputTokens,
    genAi.cacheReadInputTokens,
    genAi.cacheWriteInputTokens,
    genAi.reasoningOutputTokens,
    genAi.costUsd,
    genAi.fluxConsumed,
    genAi.streamInterrupted,
    voice.ttsInputChars,
    voice.asrAudioDuration,
    gateway.fallbackCount,
    gateway.upstreamErrors,
    gateway.keyExhaustedCount,
    gateway.sameStatusExhaustion,
    gateway.configReload,
    gateway.decryptFailures,
    gateway.subscriberState,
    gateway.configInvalidHmac,
    email.send,
    email.failures,
    rateLimit.blocked,
    observability.metricReadErrors,
    sync.requests,
    sync.feedItems,
  ]
  for (const counter of counters) counter.add(0)

  return { auth, engagement, revenue, genAi, voice, gateway, database, email, rateLimit, observability, sync }
}

const severityMap: Record<string, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  verbose: SeverityNumber.TRACE,
  log: SeverityNumber.INFO,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
}

/**
 * Emit a log record to OpenTelemetry.
 * Automatically attaches the active span's traceId/spanId when available.
 */
export function emitOtelLog(
  level: string,
  context: string,
  message: string,
  attributes?: Record<string, string | number | boolean>,
): void {
  const otelLogger = logs.getLogger(context)
  const spanContext = trace.getActiveSpan()?.spanContext()

  otelLogger.emit({
    severityNumber: severityMap[level.toLowerCase()] ?? SeverityNumber.INFO,
    severityText: level.toUpperCase(),
    body: message,
    attributes: {
      ...attributes,
      ...(spanContext && {
        trace_id: spanContext.traceId,
        span_id: spanContext.spanId,
      }),
    },
  })
}
