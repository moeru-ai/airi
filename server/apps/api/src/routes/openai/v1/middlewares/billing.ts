import type { RevenueMetrics } from '../../../../otel'
import type { ConfigKVService } from '../../../../services/adapters/config-kv'
import type { BillingPolicy, CostPricing, CostUsage } from '../../../../services/domain/billing/billing'
import type { BillingService } from '../../../../services/domain/billing/billing-service'
import type { LlmBillingService } from '../../../../services/domain/billing/llm-billing'
import type { SpeechBilling } from '../../../../services/domain/billing/speech-billing'
import type { FluxService } from '../../../../services/domain/flux'
import type { UsageInfo } from '../../../../services/domain/generation-usage'

import { createPaymentRequiredError, createServiceUnavailableError } from '@proj-airi/backend-shared/http'
import {
  ATTR_GEN_AI_REQUEST_MODEL,
} from '@proj-airi/trace-kit/semconv'
import { safeParse } from 'valibot'

import { resolveProviderCostAdapter } from '../../../../services/adapters/llm/cost'
import { billingPolicySchema, priceLlmCost } from '../../../../services/domain/billing/billing'
import { availableMicroFlux, MICRO_FLUX_PER_FLUX, microFluxToFlux } from '../../../../services/domain/billing/flux-posting'
import { estimateCancelledStreamCostUsd } from '../request-security'

export interface ChatFluxDebitInput extends UsageInfo {
  llmBilling: LlmBillingService
  revenue?: RevenueMetrics | null
  userId: string
  requestId: string
  model: string
  amount: number
  costReceipt: { provider: string, usage: CostUsage, pricing: CostPricing }
  pendingReason?: string
  stage: 'streaming' | 'non_streaming'
  logger: {
    withFields: (fields: Record<string, unknown>) => {
      warn: (message: string) => void
    }
  }
}

export type ChatBillingPolicy = BillingPolicy

interface ChatUsagePrice {
  amount: number
  costReceipt: ChatFluxDebitInput['costReceipt']
}

export interface OpenAiRouteBilling {
  authorizeChat: (userId: string) => Promise<ChatBillingPolicy>
  authorizeDispatch: (policy: ChatBillingPolicy, route: { gateway: string, model: string }) => void
  priceChatUsage: (usage: UsageInfo, policy: ChatBillingPolicy, provider: string) => ChatUsagePrice
  priceCancelledStreamUsage: (input: { inputTextChars: number, outputChars: number, generationId?: string, requestId: string }, policy: ChatBillingPolicy, provider: string) => ChatUsagePrice
  recordChatDebitFailure: (input: {
    amount: number
    model: string
    stage: 'streaming' | 'non_streaming'
  }) => void
  settleChat: (input: Omit<ChatFluxDebitInput, 'llmBilling' | 'revenue'>) => Promise<number>

}

export function createOpenAiRouteBilling(deps: {
  llmBilling: LlmBillingService
  billingService: BillingService
  configKV: ConfigKVService
  fluxService: FluxService
  revenue?: RevenueMetrics | null
  speechBilling: SpeechBilling
}): OpenAiRouteBilling {
  async function authorizeChat(userId: string): Promise<ChatBillingPolicy> {
    const costPricing = await deps.configKV.getOptional('LLM_COST_BILLING')
    const minimumBalance = await deps.configKV.getOrThrow('LLM_MINIMUM_BALANCE')
    const parsed = safeParse(billingPolicySchema, { minimumBalance, costPricing })
    if (!parsed.success)
      throw createServiceUnavailableError('LLM pricing configuration is incomplete', 'LLM_BILLING_UNAVAILABLE')
    await deps.fluxService.getFlux(userId)
    const flux = await deps.billingService.getWallet(userId)
    if (availableMicroFlux(flux) < BigInt(parsed.output.minimumBalance) * BigInt(MICRO_FLUX_PER_FLUX))
      throw createPaymentRequiredError('Insufficient flux')
    return parsed.output
  }

  function authorizeDispatch(policy: ChatBillingPolicy, route: { gateway: string, model: string }): void {
    const adapter = resolveProviderCostAdapter(route.gateway)
    if (!adapter || !Object.hasOwn(policy.costPricing, adapter.provider))
      throw createServiceUnavailableError('LLM cost adapter or price is missing', 'LLM_BILLING_UNAVAILABLE')
  }

  function priceChatUsage(usage: UsageInfo, policy: ChatBillingPolicy, provider: string): ChatUsagePrice {
    const adapter = resolveProviderCostAdapter(provider)
    if (!adapter || !Object.hasOwn(policy.costPricing, adapter.provider))
      throw createServiceUnavailableError('LLM cost adapter or price is missing', 'LLM_BILLING_UNAVAILABLE')
    const pricing = policy.costPricing[adapter.provider]
    const costUsage = adapter.extractUsage(usage)
    const charge = priceLlmCost(costUsage, pricing)
    const amount = microFluxToFlux(charge.costMicroFlux ?? 0)
    return { amount, costReceipt: { provider: adapter.provider, usage: costUsage, pricing } }
  }

  function priceCancelledStreamUsage(
    input: { inputTextChars: number, outputChars: number, generationId?: string, requestId: string },
    policy: ChatBillingPolicy,
    provider: string,
  ): ChatUsagePrice {
    const adapter = resolveProviderCostAdapter(provider)
    if (!adapter || !Object.hasOwn(policy.costPricing, adapter.provider))
      throw createServiceUnavailableError('LLM cost adapter or price is missing', 'LLM_BILLING_UNAVAILABLE')
    const pricing = policy.costPricing[adapter.provider]
    const estimate = estimateCancelledStreamCostUsd({ inputTextChars: input.inputTextChars, outputChars: input.outputChars })
    const costUsage: CostUsage = {
      source: 'model_price_table',
      generationId: input.generationId ?? `cancelled:${input.requestId}`,
      promptTokens: estimate.estimatedPromptTokens,
      completionTokens: estimate.estimatedCompletionTokens,
      costUsd: estimate.costUsd,
    }
    const charge = priceLlmCost(costUsage, pricing)
    const amount = microFluxToFlux(charge.costMicroFlux ?? 0)
    return { amount, costReceipt: { provider: adapter.provider, usage: costUsage, pricing } }
  }

  async function settleChat(input: Omit<ChatFluxDebitInput, 'llmBilling' | 'revenue'>): Promise<number> {
    return debitChatFlux({
      ...input,
      llmBilling: deps.llmBilling,
      revenue: deps.revenue,
    })
  }

  function recordChatDebitFailure(input: {
    amount: number
    model: string
    stage: 'streaming' | 'non_streaming'
  }): void {
    deps.revenue?.fluxUnbilled.add(input.amount, {
      [ATTR_GEN_AI_REQUEST_MODEL]: input.model,
      reason: 'debit_failed',
      stage: input.stage,
    })
  }

  return { authorizeChat, authorizeDispatch, priceChatUsage, priceCancelledStreamUsage, recordChatDebitFailure, settleChat }
}

export async function debitChatFlux(input: ChatFluxDebitInput): Promise<number> {
  const result = await input.llmBilling.settleLlmCost({
    provider: input.costReceipt.provider,
    userId: input.userId,
    requestId: input.requestId,
    model: input.model,
    usage: input.costReceipt.usage,
    pricing: input.costReceipt.pricing,
    pendingReason: input.pendingReason,
  })

  if (!result.replay && result.charged < result.requested) {
    input.revenue?.fluxUnbilled.add(result.requested - result.charged, {
      [ATTR_GEN_AI_REQUEST_MODEL]: input.model,
      reason: 'partial_debit_drained',
      stage: input.stage,
    })
    input.logger.withFields({
      userId: input.userId,
      requestId: input.requestId,
      requested: result.requested,
      charged: result.charged,
      unbilled: result.requested - result.charged,
    }).warn(input.stage === 'streaming'
      ? 'Partial debit after streaming — flux drained to zero'
      : 'Partial debit on non-streaming completion — flux drained to zero')
  }

  return result.feeFlux
}
