import type Redis from 'ioredis'

import type { GenAiMetrics, RateLimitMetrics, RevenueMetrics } from '../../../otel'
import type { ConfigKVService } from '../../../services/adapters/config-kv'
import type { BillingService } from '../../../services/domain/billing/billing-service'
import type { LlmBillingService } from '../../../services/domain/billing/llm-billing'
import type { SpeechBilling } from '../../../services/domain/billing/speech-billing'
import type { FluxService } from '../../../services/domain/flux'
import type { LlmRouterService } from '../../../services/domain/llm-router'
import type { ProductEventService } from '../../../services/domain/product-events'
import type { ProviderCatalogService } from '../../../services/domain/provider-catalog'
import type { RequestLogService } from '../../../services/domain/request-log'
import type { VoicePackService } from '../../../services/domain/voice-packs'
import type { VoiceUsageMeter } from '../../../services/domain/voice-usage'

export interface V1RouteDeps {
  fluxService: FluxService
  llmBilling: LlmBillingService
  billingService: BillingService
  configKV: ConfigKVService
  requestLogService: RequestLogService
  productEventService: ProductEventService
  speechBilling: SpeechBilling
  llmRouter: LlmRouterService
  voicePackService: VoicePackService
  providerCatalogService: ProviderCatalogService
  redis?: Redis | null
  genAi?: GenAiMetrics | null
  revenue?: RevenueMetrics | null
  rateLimitMetrics?: RateLimitMetrics | null
  voiceUsage?: VoiceUsageMeter | null
}
