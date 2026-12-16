import type { InferOutput } from 'valibot'

import { any, array, boolean, check, finite, integer, isoTimestamp, minValue, nonEmpty, number, object, optional, picklist, pipe, record, regex, safeInteger, string } from 'valibot'

import { generationProtocolSchema } from '../../../schemas/generation-protocol'
import { costPricingSchema } from '../../domain/billing/billing'
import { voiceCostPriceSchema } from '../../domain/voice-usage'

/**
 * LLM/TTS router config tree. Single composite entry under configKV holds the
 * entire routing surface: per-model upstream list, optional candidate groups,
 * per-upstream key array (envelope-encrypted ciphertexts), transition policies,
 * and default timeouts.
 *
 * Schema enforces:
 * - key entry id must not contain `|` — the envelope-crypto AAD uses `|` as
 *   a reserved separator between `modelName` and `keyEntryId`.
 * - keys array is non-empty per upstream (an upstream with zero keys can
 *   never serve a request and is almost certainly an admin mistake).
 *
 * Defaults at this layer apply when the admin omits the `defaults` object;
 * the router service is responsible for surfacing CONFIG_NOT_SET when the
 * whole `LLM_ROUTER_CONFIG` entry is absent.
 */
export const fallbackTriggersSchema = optional(
  object({
    httpCodes: optional(array(number()), [401, 402, 403, 429, 500, 502, 503, 504]),
    onTimeout: optional(boolean(), true),
  }),
  { httpCodes: [401, 402, 403, 429, 500, 502, 503, 504], onTimeout: true },
)

/**
 * Explicit allow-list for one routing transition.
 *
 * Unlike {@link fallbackTriggersSchema}, this contract has no permissive
 * defaults: an omitted status or timeout never authorizes a transition across
 * a configured routing boundary.
 */
export const routeFailureTriggersSchema = object({
  httpCodes: optional(array(number()), []),
  onTimeout: optional(boolean(), false),
})

export const keyEntrySchema = object({
  id: pipe(
    string(),
    nonEmpty('keys[].id must not be empty'),
    regex(/^[^|]+$/, 'keys[].id must not contain "|" (reserved AAD separator)'),
  ),
  ciphertext: pipe(string(), nonEmpty('keys[].ciphertext must not be empty')),
})

export const llmUpstreamSchema = object({
  /** Supported wire protocols. Omission permits Chat Completions only. */
  protocols: optional(array(generationProtocolSchema)),
  id: optional(pipe(
    string(),
    nonEmpty('llm.upstreams[].id must not be empty'),
    regex(/^[^|]+$/, 'llm.upstreams[].id must not contain "|"'),
  )),
  baseURL: pipe(string(), nonEmpty('llm.upstreams[].baseURL must not be empty')),
  overrideModel: optional(string()),
  keys: pipe(array(keyEntrySchema), check(v => v.length >= 1, 'llm.upstreams[].keys must contain at least 1 entry')),
  headerTemplate: optional(string(), 'Bearer {KEY}'),
  /**
   * Request headers, for example Authorization and OpenRouter `HTTP-Referer` / `X-Title`. `{KEY}` in a value is
   * replaced with the key of each attempt. Without an Authorization entry, `headerTemplate` supplies it.
   */
  headers: pipe(
    optional(record(
      pipe(string(), regex(/^[!#$%&'*+.^`|~\w-]+$/, 'llm.upstreams[].headers names must be HTTP tokens')),
      string(),
    ), {}),
    check(
      headers => Object.keys(headers).every(name => name.toLowerCase() !== 'content-type'),
      'llm.upstreams[].headers must not set content-type',
    ),
  ),
  timeoutMs: optional(number()),
})

export const llmRoutingGroupSchema = object({
  id: pipe(string(), nonEmpty('llm.routing.groups[].id must not be empty')),
  upstreamIds: pipe(
    array(pipe(string(), nonEmpty('llm.routing.groups[].upstreamIds[] must not be empty'))),
    check(v => v.length >= 1, 'llm.routing.groups[].upstreamIds must contain at least 1 entry'),
    check(v => new Set(v).size === v.length, 'llm.routing.groups[].upstreamIds must be unique'),
  ),
  retryOn: routeFailureTriggersSchema,
  continueOn: optional(routeFailureTriggersSchema),
})

export const llmRoutingSchema = object({
  groups: pipe(
    array(llmRoutingGroupSchema),
    check(v => v.length >= 1, 'llm.routing.groups must contain at least 1 entry'),
    check(v => new Set(v.map(group => group.id)).size === v.length, 'llm.routing.groups[].id must be unique'),
  ),
})

export const llmModelSchema = pipe(
  object({
    upstreams: pipe(array(llmUpstreamSchema), check(v => v.length >= 1, 'llm.models[].upstreams must contain at least 1 entry')),
    routing: optional(llmRoutingSchema),
    fallbackTriggers: fallbackTriggersSchema,
  }),
  check((model) => {
    if (model.routing == null)
      return true
    const upstreamIds = model.upstreams.map(upstream => upstream.id)
    return upstreamIds.every(id => id != null)
      && new Set(upstreamIds).size === upstreamIds.length
  }, 'llm.models[].upstreams must have unique ids when routing is configured'),
  check((model) => {
    if (model.routing == null)
      return true
    const upstreamIds = new Set(model.upstreams.map(upstream => upstream.id))
    const referencedIds = model.routing.groups.flatMap(group => group.upstreamIds)
    return referencedIds.length === upstreamIds.size
      && new Set(referencedIds).size === referencedIds.length
      && referencedIds.every(id => upstreamIds.has(id))
  }, 'llm.routing.groups must reference every upstream id exactly once'),
)

const ttsProviderSchema = picklist(['azure', 'dashscope-cosyvoice', 'fishaudio', 'stepfun', 'volcengine'])
const asrProviderSchema = picklist(['aliyun-nls', 'dashscope-fun-asr'])

export const ttsUpstreamSchema = object({
  id: optional(pipe(
    string(),
    nonEmpty('tts.upstreams[].id must not be empty'),
    regex(/^[^|]+$/, 'tts.upstreams[].id must not contain "|"'),
  )),
  baseURL: pipe(string(), nonEmpty('tts.upstreams[].baseURL must not be empty')),
  keys: pipe(array(keyEntrySchema), check(v => v.length >= 1, 'tts.upstreams[].keys must contain at least 1 entry')),
  adapterParams: optional(record(string(), any()), {}),
  // Per-app_id concurrency cap for the pool load balancer. One upstream maps to
  // one app_id (Volcengine `adapterParams.appid`), capped by the provider at a
  // small number (e.g. 10). When set on any upstream of a model, the router
  // switches from fixed-order fallback to capacity-aware routing across pools.
  // Absent = unlimited: that model keeps the original fixed-order behavior and
  // makes zero Redis calls (no regression for existing single-app configs).
  maxConcurrency: optional(pipe(number(), check(v => v >= 1, 'tts.upstreams[].maxConcurrency must be >= 1 when set'))),
})

export const ttsRoutingGroupSchema = object({
  id: pipe(string(), nonEmpty('tts.routing.groups[].id must not be empty')),
  upstreamIds: pipe(
    array(pipe(string(), nonEmpty('tts.routing.groups[].upstreamIds[] must not be empty'))),
    check(v => v.length >= 1, 'tts.routing.groups[].upstreamIds must contain at least 1 entry'),
    check(v => new Set(v).size === v.length, 'tts.routing.groups[].upstreamIds must be unique'),
  ),
  strategy: optional(picklist(['ordered', 'least-inflight']), 'ordered'),
  retryOn: routeFailureTriggersSchema,
  continueOn: optional(routeFailureTriggersSchema),
})

export const ttsRoutingSchema = object({
  groups: pipe(
    array(ttsRoutingGroupSchema),
    check(v => v.length >= 1, 'tts.routing.groups must contain at least 1 entry'),
    check(v => new Set(v.map(group => group.id)).size === v.length, 'tts.routing.groups[].id must be unique'),
  ),
})

export const streamingTtsUpstreamSchema = object({
  baseURL: pipe(string(), nonEmpty('UNSPEECH_UPSTREAM.streaming.baseURL must not be empty')),
  keys: pipe(array(keyEntrySchema), check(v => v.length >= 1, 'UNSPEECH_UPSTREAM.streaming.keys must contain at least 1 entry')),
  adapterParams: optional(record(string(), any()), {}),
  models: optional(
    array(object({
      id: pipe(string(), nonEmpty('UNSPEECH_UPSTREAM.streaming.models[].id must not be empty')),
      name: optional(string()),
      description: optional(string()),
    })),
    [],
  ),
  defaultModel: optional(pipe(
    string(),
    nonEmpty('UNSPEECH_UPSTREAM.streaming.defaultModel must not be empty'),
  )),
})

export const unspeechUpstreamSchema = object({
  restBaseURL: pipe(string(), nonEmpty('UNSPEECH_UPSTREAM.restBaseURL must not be empty')),
  streaming: optional(streamingTtsUpstreamSchema),
})

export const ttsModelSchema = pipe(
  object({
    provider: ttsProviderSchema,
    upstreams: pipe(array(ttsUpstreamSchema), check(v => v.length >= 1, 'tts.models[].upstreams must contain at least 1 entry')),
    routing: optional(ttsRoutingSchema),
    fallbackTriggers: fallbackTriggersSchema,
  }),
  check((model) => {
    if (model.routing == null)
      return true
    const upstreamIds = model.upstreams.map(upstream => upstream.id)
    return upstreamIds.every(id => id != null)
      && new Set(upstreamIds).size === upstreamIds.length
  }, 'tts.models[].upstreams must have unique ids when routing is configured'),
  check((model) => {
    if (model.routing == null)
      return true
    const upstreamIds = new Set(model.upstreams.map(upstream => upstream.id))
    const referencedIds = model.routing.groups.flatMap(group => group.upstreamIds)
    return referencedIds.length === upstreamIds.size
      && new Set(referencedIds).size === referencedIds.length
      && referencedIds.every(id => upstreamIds.has(id))
  }, 'tts.routing.groups must reference every upstream id exactly once'),
  check((model) => {
    if (model.routing == null)
      return true
    const upstreamById = new Map(model.upstreams.map(upstream => [upstream.id, upstream]))
    return model.routing.groups.every(group =>
      group.strategy !== 'least-inflight'
      || group.upstreamIds.every(id => upstreamById.get(id)?.maxConcurrency != null),
    )
  }, 'tts.routing least-inflight groups require maxConcurrency on every upstream'),
)

export const asrUpstreamSchema = object({
  keys: pipe(array(keyEntrySchema), check(v => v.length >= 1, 'asr.upstreams[].keys must contain at least 1 entry')),
  adapterParams: optional(record(string(), any()), {}),
})

export const asrModelSchema = object({
  provider: asrProviderSchema,
  upstreams: pipe(array(asrUpstreamSchema), check(v => v.length >= 1, 'asr.models[].upstreams must contain at least 1 entry')),
})

export const llmRouterDefaultsSchema = optional(
  object({
    perAttemptTimeoutMs: optional(number(), 30000),
    fullChainTimeoutMs: optional(number(), 60000),
    fallbackHttpCodes: optional(array(number()), [401, 402, 403, 429, 500, 502, 503, 504]),
  }),
  { perAttemptTimeoutMs: 30000, fullChainTimeoutMs: 60000, fallbackHttpCodes: [401, 402, 403, 429, 500, 502, 503, 504] },
)

export const llmRouterConfigSchema = object({
  llm: object({
    models: record(string(), llmModelSchema),
  }),
  tts: object({
    models: record(string(), ttsModelSchema),
  }),
  asr: optional(object({
    models: record(string(), asrModelSchema),
  })),
  defaults: llmRouterDefaultsSchema,
})

export const stripeMembershipPlanCopySchema = object({
  name: optional(string()),
  benefit: optional(string()),
})

/**
 * Runtime configuration for one Stripe-backed Capacitor membership SKU.
 * Supports both auto-renewing subscriptions (`subscription`) and one-time
 * prepaid time passes (`pass`, such as 30-day or 90-day passes payable via
 * WeChat Pay / Alipay / Card).
 */
export const stripeMembershipPlanSchema = pipe(
  object({
    tier: pipe(string(), nonEmpty('STRIPE_MEMBERSHIP_PLANS tier must not be empty')),
    billingKind: picklist(['subscription', 'pass']),
    quota: pipe(
      number(),
      safeInteger('STRIPE_MEMBERSHIP_PLANS quota must be a safe whole number'),
      minValue(1, 'STRIPE_MEMBERSHIP_PLANS quota must be >= 1'),
    ),
    durationDays: optional(pipe(
      number(),
      safeInteger('STRIPE_MEMBERSHIP_PLANS durationDays must be a safe whole number'),
      minValue(1, 'STRIPE_MEMBERSHIP_PLANS durationDays must be >= 1'),
    )),
    recommended: optional(boolean(), false),
    displayOrder: optional(pipe(number(), safeInteger()), 0),
    copy: optional(record(pipe(string(), nonEmpty()), stripeMembershipPlanCopySchema)),
  }),
  check(
    plan => plan.billingKind !== 'pass' || (plan.durationDays != null && plan.durationDays >= 1),
    'STRIPE_MEMBERSHIP_PLANS pass entries require durationDays >= 1',
  ),
)

export type StripeMembershipPlanConfig = InferOutput<typeof stripeMembershipPlanSchema>

/**
 * Config entry schemas are the single source of truth for:
 * - runtime validation
 * - default values
 * - stored JSON shape
 */
export const configEntrySchemas = {
  LLM_COST_BILLING: record(pipe(string(), nonEmpty()), costPricingSchema),
  LLM_MINIMUM_BALANCE: optional(pipe(number(), finite(), integer(), minValue(1)), 5),
  INITIAL_USER_FLUX: optional(number(), 0),
  // The change rows that one chat write can record over all member accounts of its chats. A write over it gets 413.
  SYNC_MAX_CHANGE_ROWS_PER_WRITE: optional(pipe(number(), integer(), minValue(1)), 20_000),
  // The largest preview image of a display model, in decoded bytes. A larger preview gets 413.
  DISPLAY_MODEL_PREVIEW_MAX_BYTES: optional(pipe(number(), safeInteger(), minValue(1)), 256 * 1024),
  // The account file directory: the largest file of each kind, and the total of ready files and open uploads.
  ACCOUNT_FILE_LIMITS: optional(object({
    quotaBytes: pipe(number(), safeInteger(), minValue(1)),
    maxFileBytes: object({
      'background': pipe(number(), safeInteger(), minValue(1)),
      'backdrop': pipe(number(), safeInteger(), minValue(1)),
      'sticker': pipe(number(), safeInteger(), minValue(1)),
      'mmd-motion': pipe(number(), safeInteger(), minValue(1)),
    }),
  }), {
    quotaBytes: 1024 * 1024 * 1024,
    maxFileBytes: { 'background': 20 * 1024 * 1024, 'backdrop': 20 * 1024 * 1024, 'sticker': 5 * 1024 * 1024, 'mmd-motion': 64 * 1024 * 1024 },
  }),
  FLUX_PER_1K_CHARS_TTS: number(),
  // Metric model label → upstream USD price. Feeds the estimated TTS and ASR cost series only.
  // A model without a price records usage but no cost. It never changes what users pay.
  VOICE_COST_PRICING: optional(record(pipe(string(), nonEmpty()), voiceCostPriceSchema), {}),
  // App Store product id → Flux amount to grant. AIRI and AIRI Lite each have
  // their own product ids.
  APPLE_FLUX_PACKS: optional(record(
    pipe(string(), nonEmpty('APPLE_FLUX_PACKS product ids must not be empty')),
    object({
      fluxAmount: pipe(number(), minValue(1, 'APPLE_FLUX_PACKS fluxAmount must be >= 1')),
    }),
  ), {}),
  // RevenueCat subscription product id → entitlement and per-period capacitor Flux.
  // Unused capacitor Flux dies with the billing period.
  REVENUECAT_CAPACITORS: optional(record(
    pipe(string(), nonEmpty('REVENUECAT_CAPACITORS product ids must not be empty')),
    object({
      entitlementId: pipe(string(), nonEmpty('REVENUECAT_CAPACITORS entitlementId must not be empty')),
      // The wallet stores whole Flux in a number-backed bigint column.
      // A fraction fails the database write, and an unsafe integer loses precision.
      quota: pipe(number(), safeInteger('REVENUECAT_CAPACITORS quota must be a safe whole number'), minValue(1, 'REVENUECAT_CAPACITORS quota must be >= 1')),
    }),
  ), {}),
  // Refills the capacitor bucket on a shorter window inside the billing period.
  // Unset refills once per billing period.
  CAPACITOR_RESET_INTERVAL: optional(picklist(['day', 'week'])),
  // Refills every active capacitor bucket once at this time. An admin sets it.
  CAPACITOR_RESET_AT: optional(pipe(string(), isoTimestamp('CAPACITOR_RESET_AT must be an ISO timestamp'))),
  // No default — absent means top-up is not available yet
  STRIPE_FLUX_PRODUCT_ID: optional(string()),
  // Stripe Price id → membership/pass plan metadata for Desktop/Web Capacitor plans.
  STRIPE_MEMBERSHIP_PLANS: optional(record(
    pipe(string(), nonEmpty('STRIPE_MEMBERSHIP_PLANS price ids must not be empty')),
    stripeMembershipPlanSchema,
  ), {}),
  // No default — absent lets Stripe auto-select payment methods via Dashboard config
  STRIPE_PAYMENT_METHODS: optional(array(string())),
  STRIPE_PAYMENT_METHOD_OPTIONS: optional(record(string(), any()), {}),
  // model id → (BCP-47 locale → recommended voice id). Outer key is either a
  // router TTS model id (LLM_ROUTER_CONFIG.tts.models key) for REST or a
  // streaming api_resource_id (e.g. `seed-tts-2.0`) for the streaming surface.
  // The two key spaces do not overlap. Consumed by the client to preselect a
  // voice matching UI locale per active model.
  DEFAULT_TTS_VOICES: optional(record(string(), record(string(), string())), {}),
  // Server-side alias resolution for `model: 'auto'` in /chat/completions and
  // /audio/speech. The modelName written here must exist as a key in
  // LLM_ROUTER_CONFIG.{llm,tts}.models — the router itself doesn't understand
  // `auto`, this layer translates before dispatch. No default: missing entry
  // surfaces CONFIG_NOT_SET (resolveWithDefault swallows ValiError) so a
  // misconfigured deploy fails the request instead of silently routing to an
  // empty modelName. Naked schema (not wrapped in optional) keeps the inferred
  // type tight (`string` rather than `string | undefined`) for call sites.
  DEFAULT_CHAT_MODEL: pipe(string(), nonEmpty('DEFAULT_CHAT_MODEL must not be empty')),
  DEFAULT_TTS_MODEL: pipe(string(), nonEmpty('DEFAULT_TTS_MODEL must not be empty')),
  // No default — the router throws CONFIG_NOT_SET when this entry is absent
  // so deployment configuration must populate it before traffic flows.
  LLM_ROUTER_CONFIG: optional(llmRouterConfigSchema),
  // Single unspeech deployment used for every TTS surface: REST audio/speech,
  // REST voices catalog, ws audio/speech/stream. `streaming` is optional —
  // operator may run REST-only without the ws upstream. `streaming.keys`
  // carry the upstream-provider API key (Volcengine X-Api-Key), not an
  // unspeech tenant token (unspeech itself is unauthenticated).
  UNSPEECH_UPSTREAM: optional(unspeechUpstreamSchema),
} as const

export type ConfigDefinitions = {
  [K in keyof typeof configEntrySchemas]: InferOutput<(typeof configEntrySchemas)[K]>
}

export type ConfigKey = keyof ConfigDefinitions
