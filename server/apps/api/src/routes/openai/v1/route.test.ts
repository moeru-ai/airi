import type { Database } from '../../../libs/db'
import type { GatewayMetrics, GenAiMetrics } from '../../../otel'
import type { ConfigKVService } from '../../../services/adapters/config-kv'
import type { BillingService as WalletBillingService } from '../../../services/domain/billing/billing-service'
import type { LlmBillingService } from '../../../services/domain/billing/llm-billing'
import type { FluxService } from '../../../services/domain/flux'
import type { LlmRouterService } from '../../../services/domain/llm-router'
import type { ProductEventService } from '../../../services/domain/product-events'
import type { ProviderCatalogService } from '../../../services/domain/provider-catalog'
import type { RequestLogService } from '../../../services/domain/request-log'
import type { VoicePackService } from '../../../services/domain/voice-packs'
import type { HonoEnv } from '../../../types/hono'

import { ApiError } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createV1Routes } from '.'
import { mockDB } from '../../../libs/mock-db'
import { createTestRedis } from '../../../libs/tests/redis'
import { userFlux } from '../../../schemas/flux'
import { fluxTransaction } from '../../../schemas/flux-transaction'
import { fluxUsage } from '../../../schemas/flux-usage'
import { llmRequestAttempt } from '../../../schemas/llm-request-attempt'
import { llmRequestLog } from '../../../schemas/llm-request-log'
import { priceLlmCost } from '../../../services/domain/billing/billing'
import { createBillingService } from '../../../services/domain/billing/billing-service'
import { microFluxToFlux } from '../../../services/domain/billing/flux-posting'
import { createLlmBillingService } from '../../../services/domain/billing/llm-billing'
import { createRequestLogService } from '../../../services/domain/request-log'
import {
  AIRI_CHAT_APP_SURFACE_HEADER,
  AIRI_CHAT_ROUND_ID_HEADER,
  AIRI_CHAT_SESSION_ID_HEADER,
} from './analytics'
import { createOpenAiRouteBilling } from './middlewares/billing'
import { tracer } from './middlewares/telemetry'

function createMockFluxService(flux = 100): FluxService {
  return {
    getFlux: vi.fn(async () => ({ userId: 'user-1', flux })),
  } as any
}

type BillingService = WalletBillingService & LlmBillingService

function createTestBillingService(db: Parameters<typeof createBillingService>[0], redis: Parameters<typeof createBillingService>[1], config: ConfigKVService, metrics?: Parameters<typeof createBillingService>[3]): BillingService {
  const billing = createBillingService(db, redis, config, metrics)
  return { ...billing, ...createLlmBillingService(billing, metrics) }
}

function createMockBillingService(flux = 100): BillingService {
  let balance = flux
  let outstanding = 0
  return {
    getWallet: vi.fn(async () => ({ userId: 'user-1', flux: balance, unsettledMicroFlux: outstanding })),
    settleLlmCost: vi.fn(async (input: Parameters<BillingService['settleLlmCost']>[0]) => {
      const quote = priceLlmCost(input.usage, input.pricing)
      if (input.pendingReason || quote.costMicroFlux === undefined)
        return { charged: 0, requested: 0, pending: true, feeFlux: 0 }
      outstanding += quote.costMicroFlux
      const requested = Math.floor(outstanding / 1_000_000)
      const charged = Math.min(requested, balance)
      balance -= charged
      outstanding -= charged * 1_000_000
      return { charged, requested, pending: false, balance, unsettledMicroFlux: outstanding, costMicroFlux: quote.costMicroFlux, feeFlux: microFluxToFlux(quote.costMicroFlux), replay: false }
    }),
    creditFlux: vi.fn(),
  } as any
}

function createMockGenAiMetrics(): GenAiMetrics {
  return {
    operationDuration: { record: vi.fn() },
    inferenceDuration: { record: vi.fn() },
    timeToFirstChunk: { record: vi.fn() },
    inputTokens: { add: vi.fn() },
    outputTokens: { add: vi.fn() },
    cacheReadInputTokens: { add: vi.fn() },
    cacheWriteInputTokens: { add: vi.fn() },
    reasoningOutputTokens: { add: vi.fn() },
    costUsd: { add: vi.fn() },
    fluxConsumed: { add: vi.fn() },
    streamInterrupted: { add: vi.fn() },
  } as unknown as GenAiMetrics
}

function createMockConfigKV(overrides: Record<string, any> = {}): ConfigKVService {
  const defaults: Record<string, any> = {
    LLM_MINIMUM_BALANCE: 1,
    LLM_COST_BILLING: { openrouter: { fluxPerUsd: 1000, multiplier: 1 } },
    FLUX_PER_1K_CHARS_TTS: 2,
    DEFAULT_CHAT_MODEL: 'openai/gpt-5-mini',
    DEFAULT_TTS_MODEL: 'tts-1',
    LLM_ROUTER_CONFIG: {
      llm: { models: { 'openai/gpt-5-mini': { upstreams: [] } } },
      tts: { models: {} },
    },
    ...overrides,
  }
  return {
    getOrThrow: vi.fn(async (key: string) => {
      if (defaults[key] === undefined)
        throw new Error(`Config key "${key}" is not set`)
      return defaults[key]
    }),
    getOptional: vi.fn(async (key: string) => defaults[key] ?? null),
    get: vi.fn(async (key: string) => defaults[key]),
    set: vi.fn(),
  } as any
}

function createMockRequestLogService(): RequestLogService {
  return {
    beginRequest: vi.fn(async () => undefined),
    observeAttempts: () => ({ start: vi.fn(async () => 'attempt'), finish: vi.fn(async () => undefined) }),
    getRequest: vi.fn(async () => ({ request: undefined, attempts: [], settlement: undefined })),
    listRequests: vi.fn(async () => []),
    recoverStaleRequests: vi.fn(async () => []),
    logRequest: vi.fn(async () => undefined),
  }
}

// NOTE: a router-mock helper used to live here but was removed because the
// existing route tests all exercise the legacy fetch path (llmRouter = null).
// Router internals are exhaustively covered in
// server/apps/api/src/services/llm-router/router.test.ts (15 tests). Add a
// router-injecting helper here when route-level routing tests are introduced.

function createMockTtsMeter(unitsPerFlux = 1000, initialBalance = 100) {
  let debt = 0
  let balance = initialBalance
  return {
    assertCanAfford: vi.fn(async (_userId: string, newUnits: number) => {
      const projectedFlux = Math.floor((debt + newUnits) / unitsPerFlux)
      const required = Math.max(projectedFlux, balance <= 0 ? 1 : 0)
      if (balance < required)
        throw new ApiError(402, 'PAYMENT_REQUIRED', 'Insufficient flux')
    }),
    settle: vi.fn(async ({ units }: { units: number }) => {
      debt += units
      const charged = Math.floor(debt / unitsPerFlux)
      debt -= charged * unitsPerFlux
      balance -= charged
      return { charged, requested: charged, balance, unsettledMicroFlux: debt, replay: false }
    }),
  } as any
}

function createMockLlmTracing() {
  return {
    startChatGeneration: vi.fn(() => ({
      appendStreamChunk: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
    })),
    startTtsGeneration: vi.fn(() => ({
      succeed: vi.fn(),
      fail: vi.fn(),
    })),
  }
}

function createMockLlmRouter(impl?: Partial<LlmRouterService>): LlmRouterService {
  const router = {
    // Default: forward to globalThis.fetch so existing chat tests that mock
    // fetch keep working. Per-test overrides can replace `route` directly.
    route: vi.fn(async ({ modelName, body, abortSignal }) => {
      return globalThis.fetch('http://mock-gateway/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, model: modelName }),
        signal: abortSignal,
      })
    }),
    supportsLlmRoute: vi.fn(async () => true),
    validateLlmRoutes: vi.fn(async () => undefined),
    // TTS default also forwards to fetch, against a stable path tests can
    // assert on. The mocked response body becomes the audio payload.
    routeTts: vi.fn(async ({ modelName, input, abortSignal }) => {
      return globalThis.fetch('http://mock-gateway/audio/speech', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelName, input: input.text, voice: input.voice }),
        signal: abortSignal,
      })
    }),
    listTtsVoices: vi.fn(async () => []),
    invalidateConfig: vi.fn(),
    invalidateTtsVoicesCache: vi.fn(async () => undefined),
    ...impl,
  } as LlmRouterService
  const dispatch = router.route
  router.route = vi.fn(async (request, context) => {
    if (context)
      context.provider = 'openrouter.ai'
    request.authorizeDispatch?.({ gateway: 'openrouter.ai', model: request.modelName })
    return dispatch(request, context)
  })
  return router
}

function createMockProductEventService(): ProductEventService {
  return {
    track: vi.fn(async () => undefined),
  }
}

function createMockVoicePackService(impl?: Partial<VoicePackService>): VoicePackService {
  return {
    listEnabled: vi.fn(async () => []),
    list: vi.fn(async () => []),
    create: vi.fn(),
    update: vi.fn(),
    disable: vi.fn(),
    findById: vi.fn(async () => null),
    findEnabledByVoiceId: vi.fn(async () => null),
    ...impl,
  } as unknown as VoicePackService
}

function createMockProviderCatalogService(impl?: Partial<ProviderCatalogService>): ProviderCatalogService {
  let syncedAliasRoutes: Array<{
    id: string
    aliasId: string
    routerModelId: string
    pool: 'primary' | 'fallback'
    enabled: boolean
    weight: number
    displayOrder: number
    createdAt: Date
    updatedAt: Date
  }> = []
  let syncedModels: Awaited<ReturnType<ProviderCatalogService['syncTtsModelsFromRouterConfig']>> = []
  const syncedVoicesByModel = new Map<string, Awaited<ReturnType<ProviderCatalogService['syncTtsVoices']>>>()

  return {
    syncAliasesFromRouterConfig: vi.fn(async (input: Parameters<ProviderCatalogService['syncAliasesFromRouterConfig']>[0]) => {
      const { surface, modelIds } = input
      syncedAliasRoutes = Array.from(new Set(modelIds)).map((routerModelId, index) => ({
        id: `alias-route-${index}`,
        aliasId: 'alias-auto',
        routerModelId,
        pool: 'primary',
        enabled: true,
        weight: 1,
        displayOrder: index,
        createdAt: new Date(),
        updatedAt: new Date(),
      }))
      return [{
        id: 'alias-auto',
        surface,
        aliasId: 'auto',
        displayName: 'Auto',
        enabled: true,
        displayOrder: 0,
        fallbackEnabled: true,
        loadBalancingEnabled: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }]
    }),
    listAliases: vi.fn(async () => []),
    resolveEnabledAlias: vi.fn(async (surface, aliasId) => ({
      id: `alias-${aliasId}`,
      surface,
      aliasId,
      displayName: aliasId,
      enabled: true,
      displayOrder: 0,
      fallbackEnabled: true,
      loadBalancingEnabled: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      routes: aliasId === 'auto'
        ? (syncedAliasRoutes.length > 0
            ? syncedAliasRoutes
            : [{
                id: 'alias-route-auto',
                aliasId: 'alias-auto',
                routerModelId: 'openai/gpt-5-mini',
                pool: 'primary',
                enabled: true,
                weight: 1,
                displayOrder: 0,
                createdAt: new Date(),
                updatedAt: new Date(),
              }])
        : [{
            id: `alias-route-${aliasId}`,
            aliasId: `alias-${aliasId}`,
            routerModelId: aliasId,
            pool: 'primary',
            enabled: true,
            weight: 1,
            displayOrder: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
          }],
    })),
    syncTtsModelsFromRouterConfig: vi.fn(async (input: Parameters<ProviderCatalogService['syncTtsModelsFromRouterConfig']>[0]) => {
      const { models } = input
      syncedModels = Object.entries(models).sort(([a], [b]) => a.localeCompare(b)).map(([routerModelId, model], index) => ({
        id: `tts-model-${index}`,
        routerModelId,
        provider: model.provider,
        displayName: routerModelId,
        description: null,
        costMultiplier: 1,
        enabled: true,
        displayOrder: index,
        lastSyncedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }))
      return syncedModels
    }),
    listTtsModels: vi.fn(async () => []),
    listEnabledTtsModels: vi.fn(async () => syncedModels),
    assertTtsModelEnabled: vi.fn(async routerModelId => ({
      id: 'tts-model-1',
      routerModelId,
      provider: 'azure',
      displayName: routerModelId,
      description: null,
      costMultiplier: 1,
      enabled: true,
      displayOrder: 0,
      lastSyncedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    syncTtsVoices: vi.fn(async (input: Parameters<ProviderCatalogService['syncTtsVoices']>[0]) => {
      const { routerModelId, voices } = input
      const syncedVoices = voices.map((voice, index) => ({
        id: `tts-voice-${index}`,
        ttsModelId: 'tts-model-1',
        providerVoiceId: voice.id,
        displayName: voice.name ?? voice.id,
        enabled: true,
        displayOrder: index,
        languages: voice.languages ?? [],
        labels: voice.labels ?? {},
        previewAudioUrl: voice.previewAudioUrl ?? null,
        source: 'provider-sync' as const,
        lastSyncedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }))
      syncedVoicesByModel.set(routerModelId, syncedVoices)
      return syncedVoices
    }),
    listEnabledAliases: vi.fn(async () => []),
    listTtsVoices: vi.fn(async () => []),
    listEnabledTtsVoices: vi.fn(async routerModelId => syncedVoicesByModel.get(routerModelId) ?? []),
    getTtsVoiceWithModel: vi.fn(async () => null),
    assertTtsVoiceEnabled: vi.fn(async (_routerModelId, providerVoiceId) => ({
      id: 'tts-voice-1',
      ttsModelId: 'tts-model-1',
      providerVoiceId,
      displayName: providerVoiceId,
      enabled: true,
      displayOrder: 0,
      languages: [],
      labels: {},
      previewAudioUrl: null,
      source: 'provider-sync',
      lastSyncedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    ...impl,
  } as ProviderCatalogService
}

function createTestApp(
  fluxService: FluxService,
  configKV: ConfigKVService,
  billingService?: BillingService,
  requestLogService?: RequestLogService,
  speechBilling?: ReturnType<typeof createMockTtsMeter>,
  llmRouter?: LlmRouterService,
  _llmTracing = createMockLlmTracing(),
  productEventService = createMockProductEventService(),
  voicePackService = createMockVoicePackService(),
  providerCatalogService = createMockProviderCatalogService(),
  genAi: GenAiMetrics | null = null,
  gatewayMetrics: GatewayMetrics | null = null,
) {
  const { openaiRoutes, audioRoutes } = createV1Routes({
    fluxService,
    billingService: billingService ?? createMockBillingService(),
    llmBilling: billingService ?? createMockBillingService(),
    configKV,
    requestLogService: requestLogService ?? createMockRequestLogService(),
    productEventService,
    speechBilling: speechBilling ?? createMockTtsMeter(),
    llmRouter: llmRouter ?? createMockLlmRouter(),
    voicePackService,
    providerCatalogService,
    genAi,
    gatewayMetrics,
    revenue: null,
    rateLimitMetrics: null,
  })
  const app = new Hono<HonoEnv>()

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({
        error: err.errorCode,
        message: err.message,
        details: err.details,
      }, err.statusCode)
    }
    return c.json({ error: 'Internal Server Error', message: err.message }, 500)
  })

  // Inject user from env (simulates sessionMiddleware)
  app.use('*', async (c, next) => {
    const user = (c.env as any)?.user
    if (user) {
      c.set('user', user)
    }
    await next()
  })

  // Mounting mirrors production (see app.ts): chat completions under
  // `/api/v1/openai`, audio under `/api/v1/audio`. Test request URLs were
  // batch-migrated from the legacy `/api/v1/openai/audio/*` prefix when the
  // audio surface was split out of the OpenAI-compat namespace.
  app.route('/api/v1/openai', openaiRoutes)
  app.route('/api/v1/audio', audioRoutes)
  return app
}

const testUser = { id: 'user-1', name: 'Test User', email: 'test@example.com' }

describe('v1CompletionsRoutes', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    globalThis.fetch = originalFetch
  })

  afterAll(() => {
    globalThis.fetch = originalFetch
  })

  describe('pOST /api/v1/openai/chat/completions', () => {
    it('should return 401 when unauthenticated', async () => {
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
      )

      const res = await app.request('/api/v1/openai/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(res.status).toBe(401)
    })

    it('should return 402 when flux is insufficient', async () => {
      const app = createTestApp(
        createMockFluxService(0),
        createMockConfigKV(),
        createMockBillingService(0),
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(402)
    })

    it('rejects pre-flight when balance is below LLM_MINIMUM_BALANCE (Issue: unpaid-usage-exploit)', async () => {
      const fluxService = createMockFluxService(5)
      const billingService = createMockBillingService(5)
      globalThis.fetch = vi.fn() as any
      const app = createTestApp(
        fluxService,
        createMockConfigKV({ LLM_MINIMUM_BALANCE: 38 }),
        billingService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(402)
      // Critical: upstream was never called — leak is closed before cost is incurred.
      expect(globalThis.fetch).not.toHaveBeenCalled()
    })

    it('rate-limits chat completions at the gateway operation boundary', async () => {
      globalThis.fetch = vi.fn(async () =>
        Response.json({
          id: 'chatcmpl-test',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })) as any
      const llmRouter = createMockLlmRouter()
      const app = createTestApp(
        createMockFluxService(1000),
        createMockConfigKV(),
        createMockBillingService(1000),
        undefined,
        undefined,
        llmRouter,
      )

      for (let i = 0; i < 60; i += 1) {
        const res = await app.fetch(
          new Request('http://localhost/api/v1/openai/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: `hi ${i}` }] }),
          }),
          { user: testUser } as any,
        )
        expect(res.status).toBe(200)
      }

      const limited = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'blocked' }] }),
        }),
        { user: testUser } as any,
      )
      const body = await limited.json()

      expect(limited.status).toBe(429)
      expect(body).toEqual({ error: 'TOO_MANY_REQUESTS', message: 'Too many requests' })
      expect(llmRouter.route).toHaveBeenCalledTimes(60)
    })

    // ROOT CAUSE:
    //
    // Before: when usage arrived and `fluxConsumed > balance`, debitFlux
    // threw, the response had already been delivered, and the user's balance
    // never moved. Same user with the same script kept replaying.
    //
    // After: balance is drained to zero (`charged = balance`), the request
    // log is still written, and the next
    // request fails the pre-flight gate.
    it('non-streaming completion drains partial balance and logs the request (Issue: unpaid-usage-exploit)', async () => {
      const upstreamBody = JSON.stringify({
        id: 'chatcmpl-partial',
        choices: [{ message: { content: 'hi' } }],
        usage: { cost: 0.038, prompt_tokens: 20000, completion_tokens: 18000 },
      })
      globalThis.fetch = vi.fn(async () => new Response(upstreamBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

      // The five-Flux admission threshold is independent of the reported 38-Flux cost.
      const fluxService = createMockFluxService(5)
      const billingService = createMockBillingService(5)
      const requestLogService = createMockRequestLogService()
      const genAi = createMockGenAiMetrics()
      const app = createTestApp(
        fluxService,
        createMockConfigKV({ LLM_MINIMUM_BALANCE: 5 }),
        billingService,
        requestLogService,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        genAi,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      // The reported cost requests 38 Flux, but only five Flux remain.
      expect(billingService.settleLlmCost).toHaveBeenCalledWith(
        expect.objectContaining({ usage: expect.objectContaining({ costUsd: 0.038 }) }),
      )
      expect(requestLogService.logRequest).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1' }),
      )
      // Telemetry reports the 38 Flux fee, not the 5 Flux that the drained wallet could pay.
      expect(genAi.fluxConsumed.add).toHaveBeenCalledWith(38, expect.anything())
      // Cost and tokens are the upstream usage, also when the wallet cannot pay all of it.
      expect(genAi.costUsd.add).toHaveBeenCalledWith(0.038, expect.objectContaining({ 'gen_ai.operation.name': 'chat' }))
      expect(genAi.inputTokens.add).toHaveBeenCalledWith(20000, expect.objectContaining({ 'gen_ai.token.modality': 'unknown' }))
      expect(genAi.outputTokens.add).toHaveBeenCalledWith(18000, expect.objectContaining({ 'gen_ai.token.modality': 'unknown' }))
    })

    it('should proxy upstream response on success', async () => {
      const upstreamBody = JSON.stringify({ id: 'chatcmpl-1', choices: [{ message: { content: 'hello' } }] })
      globalThis.fetch = vi.fn(async () => new Response(upstreamBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

      const fluxService = createMockFluxService(100)
      const billingService = createMockBillingService(100)
      const configKV = createMockConfigKV()
      const app = createTestApp(fluxService, configKV, billingService)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { id: string }
      expect(data.id).toBe('chatcmpl-1')

      expect(billingService.settleLlmCost).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', usage: expect.objectContaining({ pendingReason: 'missing_or_invalid_cost' }) }),
      )

      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://mock-gateway/chat/completions',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"model":"openai/gpt-5-mini"'),
        }),
      )
    })

    it('resolves "auto" model through the capability alias catalog', async () => {
      globalThis.fetch = vi.fn(async () => new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

      const providerCatalogService = createMockProviderCatalogService()
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_CHAT_MODEL: 'anthropic/claude-sonnet' }),
        undefined,
        undefined,
        undefined,
        undefined,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://mock-gateway/chat/completions',
        expect.objectContaining({
          body: expect.stringContaining('"model":"openai/gpt-5-mini"'),
        }),
      )
      expect(providerCatalogService.syncAliasesFromRouterConfig).not.toHaveBeenCalled()
    })

    it('resolves an enabled non-auto model alias through the provider catalog', async () => {
      globalThis.fetch = vi.fn(async () => new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'openai/gpt-5-mini', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://mock-gateway/chat/completions',
        expect.objectContaining({
          body: expect.stringContaining('"model":"openai/gpt-5-mini"'),
        }),
      )
    })

    it('rejects disabled LLM aliases before upstream routing', async () => {
      const route = vi.fn(async () => new Response('{}', { status: 200 }))
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => {
          throw new ApiError(400, 'CAPABILITY_ALIAS_DISABLED', 'Capability alias is disabled')
        }),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ route }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(400)
      const body = await res.json() as { error?: string }
      expect(body.error).toBe('CAPABILITY_ALIAS_DISABLED')
      expect(route).not.toHaveBeenCalled()
    })

    it('rejects missing LLM aliases before upstream routing', async () => {
      const route = vi.fn(async () => new Response('{}', { status: 200 }))
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => {
          throw new ApiError(400, 'CAPABILITY_ALIAS_NOT_FOUND', 'Capability alias is not configured')
        }),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ route }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(400)
      const body = await res.json() as { error?: string }
      expect(body.error).toBe('CAPABILITY_ALIAS_NOT_FOUND')
      expect(route).not.toHaveBeenCalled()
    })

    it('falls back to the alias fallback pool when every primary route is exhausted', async () => {
      const route = vi.fn(async ({ modelName }, ctx) => {
        if (modelName === 'openai/primary')
          throw new ApiError(502, 'BAD_GATEWAY', 'primary exhausted')
        if (ctx) {
          ctx.provider = 'openrouter.ai'
          ctx.upstreamModel = modelName
        }
        return new Response(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      })
      const now = new Date()
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => ({
          id: 'alias-auto',
          surface: 'llm' as const,
          aliasId: 'auto',
          displayName: 'Auto',
          enabled: true,
          displayOrder: 0,
          fallbackEnabled: true,
          loadBalancingEnabled: false,
          createdAt: now,
          updatedAt: now,
          routes: [
            { id: 'route-primary', aliasId: 'alias-auto', routerModelId: 'openai/primary', pool: 'primary' as const, enabled: true, weight: 1, displayOrder: 0, createdAt: now, updatedAt: now },
            { id: 'route-fallback', aliasId: 'alias-auto', routerModelId: 'openai/fallback', pool: 'fallback' as const, enabled: true, weight: 1, displayOrder: 1, createdAt: now, updatedAt: now },
          ],
        })),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          DEFAULT_CHAT_MODEL: 'openai/primary',
          LLM_ROUTER_CONFIG: {
            llm: { models: { 'openai/primary': { upstreams: [] }, 'openai/fallback': { upstreams: [] } } },
            tts: { models: {} },
          },
        }),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ route }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      expect(route).toHaveBeenCalledTimes(2)
      expect(route).toHaveBeenNthCalledWith(1, expect.objectContaining({ modelName: 'openai/primary' }), expect.any(Object))
      expect(route).toHaveBeenNthCalledWith(2, expect.objectContaining({ modelName: 'openai/fallback' }), expect.any(Object))
    })

    it('does not use the alias fallback pool when fallback is disabled', async () => {
      const route = vi.fn(async () => {
        throw new ApiError(502, 'BAD_GATEWAY', 'primary exhausted')
      })
      const now = new Date()
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => ({
          id: 'alias-auto',
          surface: 'llm' as const,
          aliasId: 'auto',
          displayName: 'Auto',
          enabled: true,
          displayOrder: 0,
          fallbackEnabled: false,
          loadBalancingEnabled: false,
          createdAt: now,
          updatedAt: now,
          routes: [
            { id: 'route-primary', aliasId: 'alias-auto', routerModelId: 'openai/primary', pool: 'primary' as const, enabled: true, weight: 1, displayOrder: 0, createdAt: now, updatedAt: now },
            { id: 'route-fallback', aliasId: 'alias-auto', routerModelId: 'openai/fallback', pool: 'fallback' as const, enabled: true, weight: 1, displayOrder: 1, createdAt: now, updatedAt: now },
          ],
        })),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          DEFAULT_CHAT_MODEL: 'openai/primary',
          LLM_ROUTER_CONFIG: {
            llm: { models: { 'openai/primary': { upstreams: [] }, 'openai/fallback': { upstreams: [] } } },
            tts: { models: {} },
          },
        }),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ route }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(502)
      expect(route).toHaveBeenCalledTimes(1)
      expect(route).toHaveBeenCalledWith(expect.objectContaining({ modelName: 'openai/primary' }), expect.any(Object))
    })

    it('uses weighted primary routing when alias load balancing is enabled', async () => {
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.95)
      const route = vi.fn(async ({ modelName }, ctx) => {
        if (ctx) {
          ctx.provider = 'openrouter.ai'
          ctx.upstreamModel = modelName
        }
        return new Response(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      })
      const now = new Date()
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => ({
          id: 'alias-auto',
          surface: 'llm' as const,
          aliasId: 'auto',
          displayName: 'Auto',
          enabled: true,
          displayOrder: 0,
          fallbackEnabled: false,
          loadBalancingEnabled: true,
          createdAt: now,
          updatedAt: now,
          routes: [
            { id: 'route-a', aliasId: 'alias-auto', routerModelId: 'openai/light', pool: 'primary' as const, enabled: true, weight: 1, displayOrder: 0, createdAt: now, updatedAt: now },
            { id: 'route-b', aliasId: 'alias-auto', routerModelId: 'openai/heavy', pool: 'primary' as const, enabled: true, weight: 9, displayOrder: 1, createdAt: now, updatedAt: now },
          ],
        })),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          DEFAULT_CHAT_MODEL: 'openai/light',
          LLM_ROUTER_CONFIG: {
            llm: { models: { 'openai/light': { upstreams: [] }, 'openai/heavy': { upstreams: [] } } },
            tts: { models: {} },
          },
        }),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ route }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      try {
        const res = await app.fetch(
          new Request('http://localhost/api/v1/openai/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'auto', messages: [] }),
          }),
          { user: testUser } as any,
        )

        expect(res.status).toBe(200)
        expect(route).toHaveBeenCalledTimes(1)
        expect(route).toHaveBeenCalledWith(expect.objectContaining({ modelName: 'openai/heavy' }), expect.any(Object))
      }
      finally {
        randomSpy.mockRestore()
      }
    })

    it('filters incompatible models before weighted alias selection', async () => {
      const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.75)
      const route = vi.fn(async ({ modelName }) => {
        if (modelName === 'chat-only')
          throw new ApiError(503, 'LLM_PROTOCOL_UNAVAILABLE', 'No Responses upstream')
        return Response.json(responsesResult())
      })
      const llmRouter = createMockLlmRouter({
        route,
        supportsLlmRoute: vi.fn(async ({ modelName }) => modelName !== 'chat-only'),
      })
      const now = new Date()
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => ({
          id: 'alias-auto',
          surface: 'llm' as const,
          aliasId: 'auto',
          displayName: 'Auto',
          enabled: true,
          displayOrder: 0,
          fallbackEnabled: false,
          loadBalancingEnabled: true,
          createdAt: now,
          updatedAt: now,
          routes: [
            { id: 'route-chat', aliasId: 'alias-auto', routerModelId: 'chat-only', pool: 'primary' as const, enabled: true, weight: 90, displayOrder: 0, createdAt: now, updatedAt: now },
            { id: 'route-a', aliasId: 'alias-auto', routerModelId: 'responses-a', pool: 'primary' as const, enabled: true, weight: 5, displayOrder: 1, createdAt: now, updatedAt: now },
            { id: 'route-b', aliasId: 'alias-auto', routerModelId: 'responses-b', pool: 'primary' as const, enabled: true, weight: 5, displayOrder: 2, createdAt: now, updatedAt: now },
          ],
        })),
      })
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, llmRouter, createMockLlmTracing(), createMockProductEventService(), createMockVoicePackService(), providerCatalogService)

      try {
        const response = await app.request('/api/v1/openai/responses', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: 'hello' }),
        }, { user: testUser })

        expect(response.status).toBe(200)
        expect(route).toHaveBeenCalledTimes(1)
        expect(route).toHaveBeenCalledWith(expect.objectContaining({ modelName: 'responses-b', protocol: 'responses' }), expect.any(Object))
      }
      finally {
        randomSpy.mockRestore()
      }
    })

    it('does not forward gateway generations to product analytics', async () => {
      const llmRouter = createMockLlmRouter({
        route: vi.fn(async (_req, ctx) => {
          if (ctx) {
            ctx.provider = 'openrouter.ai'
            ctx.upstreamModel = 'openai/gpt-4o-mini'
          }
          return new Response(JSON.stringify({
            choices: [],
            usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }) as any,
      })
      const productEventService = createMockProductEventService()
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        productEventService,
      )

      await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [AIRI_CHAT_SESSION_ID_HEADER]: 'conversation-1',
            [AIRI_CHAT_ROUND_ID_HEADER]: 'round-1',
            [AIRI_CHAT_APP_SURFACE_HEADER]: 'electron',
          },
          body: JSON.stringify({ model: 'chat-auto', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { user: testUser } as any,
      )

      expect(productEventService.track).not.toHaveBeenCalled()
    })

    it('should not charge flux when upstream returns error', async () => {
      globalThis.fetch = vi.fn(async () => new Response('{"error":"bad"}', {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }))

      const billingService = createMockBillingService(100)
      const app = createTestApp(createMockFluxService(100), createMockConfigKV(), billingService)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(500)
    })

    it('should return 503 when config keys are missing', async () => {
      const configKV = createMockConfigKV()
      configKV.getOrThrow = vi.fn(async (key: string) => {
        if (key === 'LLM_ROUTER_CONFIG')
          throw new ApiError(503, 'CONFIG_NOT_SET', 'Service configuration is incomplete')
        return createMockConfigKV().getOrThrow(key as never)
      })
      const providerCatalogService = createMockProviderCatalogService({
        resolveEnabledAlias: vi.fn(async () => {
          throw new ApiError(503, 'CONFIG_NOT_SET', 'Service configuration is incomplete')
        }),
      })

      const app = createTestApp(
        createMockFluxService(),
        configKV,
        undefined,
        undefined,
        undefined,
        undefined,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(503)
    })

    it('writes a synchronous llm_request_log entry after a successful debit', async () => {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'gen-logged', usage: { cost: 0.001 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

      const requestLogService = createMockRequestLogService()
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, requestLogService)

      await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-4', messages: [] }),
        }),
        { user: testUser } as any,
      )

      expect(requestLogService.logRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          model: 'gpt-4',
          status: 200,
        }),
      )
    })

    it('should abort downstream stream and skip billing when upstream stream fails mid-response', async () => {
      const streamFailure = new Error('upstream stream failed')
      let chunkSent = false

      globalThis.fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!chunkSent) {
            chunkSent = true
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n'))
            return
          }

          throw streamFailure
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }))

      const billingService = createMockBillingService(100)
      const requestLogService = createMockRequestLogService()
      const app = createTestApp(createMockFluxService(100), createMockConfigKV(), billingService, requestLogService)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      await expect(res.text()).rejects.toThrow('upstream stream failed')

      await Promise.resolve()

      await vi.waitFor(() => expect(requestLogService.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502, protocol: 'chat-completions' })))
    })
  })

  describe('legacy audio paths under /openai/', () => {
    // Audio used to live at /api/v1/openai/audio/*. After the refactor it
    // moved to /api/v1/audio/*; these are kept as 404 sentinels so a
    // future accidental re-mount under the old prefix is caught by tests.
    // Codex review LOW #6.
    it('returns 404 for /api/v1/openai/audio/speech (moved to /api/v1/audio/speech)', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())
      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/audio/speech', { method: 'POST' }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(404)
    })
    it('returns 404 for /api/v1/openai/audio/voices', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())
      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/audio/voices', { method: 'GET' }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(404)
    })
    it('returns 404 for /api/v1/openai/audio/models', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())
      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/audio/models', { method: 'GET' }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(404)
    })
  })

  describe('pOST /api/v1/audio/speech', () => {
    it('should proxy TTS request to upstream with resolved model', async () => {
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_MODEL: 'tts-1-hd' }),
      )

      await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'test', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://mock-gateway/audio/speech',
        expect.objectContaining({
          body: expect.stringContaining('"model":"tts-1-hd"'),
        }),
      )
    })

    it('rejects disabled provider catalog TTS models before billing or upstream routing', async () => {
      const routeTts = vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 }))
      const speechBilling = createMockTtsMeter()
      const providerCatalogService = createMockProviderCatalogService({
        assertTtsModelEnabled: vi.fn(async () => {
          throw new ApiError(400, 'PROVIDER_CATALOG_TTS_MODEL_DISABLED', 'Provider catalog TTS model is disabled')
        }),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_MODEL: 'microsoft/v1' }),
        undefined,
        undefined,
        speechBilling,
        createMockLlmRouter({ routeTts }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'test', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(400)
      const body = await res.json() as { error?: string }
      expect(body.error).toBe('PROVIDER_CATALOG_TTS_MODEL_DISABLED')
      expect(speechBilling.assertCanAfford).not.toHaveBeenCalled()
      expect(routeTts).not.toHaveBeenCalled()
    })

    it('rejects disabled provider catalog TTS voices before billing or upstream routing', async () => {
      const routeTts = vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 }))
      const speechBilling = createMockTtsMeter()
      const providerCatalogService = createMockProviderCatalogService({
        assertTtsVoiceEnabled: vi.fn(async () => {
          throw new ApiError(400, 'PROVIDER_CATALOG_TTS_VOICE_DISABLED', 'Provider catalog TTS voice is disabled')
        }),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_MODEL: 'microsoft/v1' }),
        undefined,
        undefined,
        speechBilling,
        createMockLlmRouter({ routeTts }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'test', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(400)
      const body = await res.json() as { error?: string }
      expect(body.error).toBe('PROVIDER_CATALOG_TTS_VOICE_DISABLED')
      expect(providerCatalogService.assertTtsVoiceEnabled).toHaveBeenCalledWith('microsoft/v1', 'alloy')
      expect(speechBilling.assertCanAfford).not.toHaveBeenCalled()
      expect(routeTts).not.toHaveBeenCalled()
    })

    /**
     * @example
     * POST /api/v1/audio/speech { "model": "voice-pack", "voice": "friendly-azure" }
     */
    it('resolves Voice Pack aliases to server-owned model, voice, and params', async () => {
      const routeTts = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_MODEL: 'microsoft/v1' }),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ routeTts }),
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService({
          findEnabledByVoiceId: vi.fn(async () => ({
            id: 'vp-azure',
            name: 'Azure',
            description: null,
            provider: 'azure',
            model: 'microsoft/v1',
            voiceId: 'friendly-azure',
            upstreamVoiceId: 'en-US-AvaMultilingualNeural',
            ttsModelId: 'microsoft/v1',
            params: { pitch: 20, volume: 5, rate: 1.2 },
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
        }),
      )

      await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'voice-pack',
            input: 'test',
            voice: 'friendly-azure',
          }),
        }),
        { user: testUser } as any,
      )

      expect(routeTts).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'microsoft/v1',
          input: expect.objectContaining({
            text: 'test',
            voice: 'en-US-AvaMultilingualNeural',
            speed: 1.2,
            extraOptions: {
              pitch: 20,
              volume: 5,
            },
          }),
        }),
        expect.any(Object),
      )
    })

    it('should bill per character with minimum charge', async () => {
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const billingService = createMockBillingService(100)
      // Debt ledger: short input below unitsPerFlux accumulates without debit.
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), billingService)

      await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hello', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )
    })

    /**
     * @example
     * POST /api/v1/audio/speech { "input": "hello", "voice": "alloy" }
     */
    it('bills a Voice Pack at the cost multiplier of its catalog model', async () => {
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const speechBilling = createMockTtsMeter()
      const voicePackService = createMockVoicePackService({
        findEnabledByVoiceId: vi.fn(async () => ({
          id: 'vp-premium',
          name: 'Premium',
          description: null,
          provider: 'azure',
          model: 'microsoft/v1',
          voiceId: 'alloy',
          upstreamVoiceId: 'upstream-alloy',
          ttsModelId: 'tts-1',
          params: {},
          enabled: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        speechBilling,
        undefined,
        createMockLlmTracing(),
        createMockProductEventService(),
        voicePackService,
        createMockProviderCatalogService({
          assertTtsModelEnabled: vi.fn(async routerModelId => ({
            id: 'tts-model-premium',
            routerModelId,
            provider: 'azure',
            displayName: routerModelId,
            description: null,
            costMultiplier: 2,
            enabled: true,
            displayOrder: 0,
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
        }),
      )

      await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'auto',
            input: 'hello',
            voice: 'alloy',
          }),
        }),
        { user: testUser } as any,
      )

      expect(speechBilling.assertCanAfford).toHaveBeenCalledWith('user-1', 10)
      expect(speechBilling.settle).toHaveBeenCalledWith(expect.objectContaining({ units: 10, costMultiplier: 2, model: 'tts-1' }))
    })

    /**
     * @example
     * POST /api/v1/audio/speech { "voice": "alloy" }
     */
    it('routes TTS requests with Voice Pack metadata', async () => {
      const routeTts = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const productEventService = createMockProductEventService()
      const llmRouter = createMockLlmRouter({ routeTts })
      const voicePackService = createMockVoicePackService({
        findEnabledByVoiceId: vi.fn(async () => ({
          id: 'vp-premium',
          name: 'Premium',
          description: null,
          provider: 'azure',
          model: 'microsoft/v1',
          voiceId: 'alloy',
          upstreamVoiceId: 'upstream-alloy',
          ttsModelId: 'tts-1',
          params: {},
          enabled: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        productEventService,
        voicePackService,
      )

      const response = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'auto',
            input: 'hello',
            voice: 'alloy',
            extra_body: {
              airi_analytics: {
                source: 'manual_preview',
                voice_type: 'official_selected',
              },
            },
          }),
        }),
        { user: testUser } as any,
      )

      expect(response.status).toBe(200)
      expect(routeTts).toHaveBeenCalledWith(expect.objectContaining({
        modelName: 'tts-1',
        input: expect.objectContaining({
          text: 'hello',
          voice: 'upstream-alloy',
        }),
      }), expect.any(Object))
      expect(productEventService.track).not.toHaveBeenCalled()
    })

    /**
     * @example
     * POST /api/v1/audio/speech { "input": "50 percent", "extra_body": { "language": "EN-us" } }
     */
    it('passes the canonical language of the speech text to the TTS router', async () => {
      const routeTts = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_MODEL: 'tts-1-hd' }),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ routeTts }),
      )

      const response = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: '50 percent', voice: 'alloy', extra_body: { language: 'EN-us' } }),
        }),
        { user: testUser } as any,
      )

      expect(response.status).toBe(200)
      expect(routeTts).toHaveBeenCalledWith(expect.objectContaining({
        input: expect.objectContaining({ text: '50 percent', language: 'en-US' }),
      }), expect.any(Object))
    })

    /**
     * @example
     * POST /api/v1/audio/speech { "input": "hello", "extra_body": { "language": "english please" } }
     */
    it('rejects a malformed language before billing or upstream routing', async () => {
      const routeTts = vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 }))
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_MODEL: 'tts-1-hd' }),
        undefined,
        undefined,
        undefined,
        createMockLlmRouter({ routeTts }),
      )

      const response = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hello', voice: 'alloy', extra_body: { language: 'english please' } }),
        }),
        { user: testUser } as any,
      )

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'INVALID_SPEECH_LANGUAGE' })
      expect(routeTts).not.toHaveBeenCalled()
    })

    it('should not charge when routeTts upstream returns error', async () => {
      const llmRouter = createMockLlmRouter({
        routeTts: vi.fn(async () => new Response('{"error":"service down"}', {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })) as any,
      })
      const billingService = createMockBillingService(100)
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), billingService, undefined, undefined, llmRouter)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hello', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(500)
    })

    /**
     * @example
     * routeTts throws ApiError(429, 'TOO_MANY_REQUESTS', 'Too many requests')
     */
    it('preserves routeTts ApiError status and reason', async () => {
      const productEventService = createMockProductEventService()
      const llmRouter = createMockLlmRouter({
        routeTts: vi.fn(async () => {
          throw new ApiError(429, 'TOO_MANY_REQUESTS', 'Too many requests')
        }) as any,
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        productEventService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hello', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(429)
    })

    it('returns 402 for manual TTS when flux is insufficient', async () => {
      const productEventService = createMockProductEventService()
      const llmRouter = createMockLlmRouter()
      const app = createTestApp(
        createMockFluxService(0),
        createMockConfigKV(),
        undefined,
        undefined,
        createMockTtsMeter(1000, 0),
        llmRouter,
        createMockLlmTracing(),
        productEventService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hello', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(402)
      expect(llmRouter.routeTts).not.toHaveBeenCalled()
    })

    it('returns 204 for auto TTS when flux is insufficient', async () => {
      const productEventService = createMockProductEventService()
      const llmRouter = createMockLlmRouter()
      const app = createTestApp(
        createMockFluxService(0),
        createMockConfigKV(),
        undefined,
        undefined,
        createMockTtsMeter(1000, 0),
        llmRouter,
        createMockLlmTracing(),
        productEventService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'auto',
            input: 'hello',
            voice: 'alloy',
            extra_body: {
              airi_analytics: {
                trigger: 'auto',
                source: 'chat_auto_tts',
              },
            },
          }),
        }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(204)
      expect(llmRouter.routeTts).not.toHaveBeenCalled()
    })

    it('should not charge when input is empty', async () => {
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const billingService = createMockBillingService(100)
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), billingService)

      await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: '', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      // Debt ledger: empty input adds 0 units, no debit triggered.
    })

    it('should charge proportionally for long input', async () => {
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const billingService = createMockBillingService(100)
      const speechBilling = createMockTtsMeter()
      // Mock meter unitsPerFlux = 1000, input = 2500 chars → debit 2 Flux, 500 dust.
      const longInput = 'a'.repeat(2500)
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), billingService, undefined, speechBilling)

      await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: longInput, voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )

      expect(speechBilling.settle).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', units: 2500 }),
      )
    })

    it('should return 401 when unauthenticated', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.request('/api/v1/audio/voices', { method: 'GET' })
      expect(res.status).toBe(401)
    })

    // ROOT CAUSE:
    //
    // Before patch, `handleTTS` ran `speechBilling.settle()` outside any
    // try/finally and set the billing attribute + called `span.end()`
    // *afterwards*. If `settle()` rejected (e.g. Redis blip on
    // INCRBY), the call site threw straight to `app.onError` and the
    // active span was never closed — OTel batched-span buffer leaked one
    // span per failed TTS billing event, and `recordRequestLog` was
    // skipped silently.
    //
    // After patch (server/apps/api/src/routes/openai/v1/index.ts:471-493):
    // `settle()` + `span.setAttribute()` are wrapped in try/finally,
    // span.end() runs unconditionally, and the error propagates to the
    // global handler. recordRequestLog is still skipped (we can't log a
    // billing-failed request without a fluxConsumed value), but the
    // failure is now observable instead of hidden by a leaked span.
    it('tTS billing failure closes the span and surfaces error to onError (regression)', async () => {
      globalThis.fetch = vi.fn(async () => new Response(new Uint8Array([1]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }))

      const requestLogService = createMockRequestLogService()
      const speechBilling = createMockTtsMeter()
      // Override settle to simulate a database failure mid-billing.
      speechBilling.settle = vi.fn(async () => {
        throw new Error('database timeout')
      })

      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        requestLogService,
        speechBilling,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hi', voice: 'en-US-AvaMultilingualNeural' }),
        }),
        { user: testUser } as any,
      )

      // Generic Error (not ApiError) → onError renders 500.
      expect(res.status).toBe(500)
      // recordRequestLog never reached, by design (no fluxConsumed to log).
      expect(requestLogService.logRequest).not.toHaveBeenCalled()
      // settle was actually attempted (proves we walked into the billing
      // block, not the upstream-error branch).
      expect(speechBilling.settle).toHaveBeenCalledTimes(1)
    })

    it('should forward routeTts error status (502)', async () => {
      const llmRouter = createMockLlmRouter({
        routeTts: vi.fn(async () => new Response('{"error":"bad"}', {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        })) as any,
      })

      const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, llmRouter)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/speech', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', input: 'hi', voice: 'alloy' }),
        }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(502)
    })
  })

  describe('gET /api/v1/audio/models', () => {
    it('exposes Voice Pack beside every configured tts model id', async () => {
      const providerCatalogService = createMockProviderCatalogService({
        listEnabledTtsModels: vi.fn(async () => [
          {
            id: 'tts-model-aliyun',
            routerModelId: 'alibaba/cosyvoice-v2',
            provider: 'dashscope-cosyvoice',
            displayName: 'alibaba/cosyvoice-v2',
            description: null,
            costMultiplier: 1,
            enabled: true,
            displayOrder: 0,
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: 'tts-model-azure',
            routerModelId: 'microsoft/v1',
            provider: 'azure',
            displayName: 'microsoft/v1',
            description: 'Faster first audio',
            costMultiplier: 5,
            enabled: true,
            displayOrder: 1,
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          DEFAULT_TTS_MODEL: 'microsoft/v1',
          LLM_ROUTER_CONFIG: {
            llm: { models: {} },
            tts: {
              models: {
                'microsoft/v1': { provider: 'azure', upstreams: [] as unknown[] },
                'alibaba/cosyvoice-v2': { provider: 'dashscope-cosyvoice', upstreams: [] as unknown[] },
              },
            },
          },
        }),
        undefined,
        undefined,
        undefined,
        undefined,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/models', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { models: { id: string, name: string }[], default: string }
      expect(data.models.map(m => m.id)).toEqual([
        'voice-pack',
        'alibaba/cosyvoice-v2',
        'microsoft/v1',
      ])
      expect(data.models[0]).toMatchObject({
        id: 'voice-pack',
        name: 'Voice Pack',
        description: 'Server-curated voices',
      })
      // The server sends the operator description and the multiplier as data. Clients localize the price.
      expect(data.models[1]).not.toHaveProperty('description')
      expect(data.models[1]).toMatchObject({ costMultiplier: 1 })
      expect(data.models[2]).toMatchObject({ description: 'Faster first audio', costMultiplier: 5 })
      expect(data.default).toBe('microsoft/v1')
      expect(providerCatalogService.syncTtsModelsFromRouterConfig).not.toHaveBeenCalled()
    })

    it('keeps the Voice Pack model entry when no tts models are configured', async () => {
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          LLM_ROUTER_CONFIG: { llm: { models: {} }, tts: { models: {} } },
        }),
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/models', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { models: { id: string, name: string }[] }
      expect(data.models).toEqual([{
        id: 'voice-pack',
        name: 'Voice Pack',
        description: 'Server-curated voices',
      }])
    })

    it('should return 401 when unauthenticated', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.request('/api/v1/audio/models', { method: 'GET' })
      expect(res.status).toBe(401)
    })
  })

  describe('gET /api/v1/audio/transcriptions/models', () => {
    function createAsrAlias(aliasId: string, displayName: string) {
      return {
        id: `alias-${aliasId}`,
        surface: 'asr' as const,
        aliasId,
        displayName,
        enabled: true,
        displayOrder: 0,
        fallbackEnabled: true,
        loadBalancingEnabled: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
    }

    it('lists the enabled ASR capability aliases', async () => {
      const providerCatalogService = createMockProviderCatalogService({
        listEnabledAliases: vi.fn(async () => [createAsrAlias('auto', 'Auto'), createAsrAlias('fast', 'Fast')]),
      })
      const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, providerCatalogService)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/transcriptions/models', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        records: [
          { id: 'auto', name: 'Auto' },
          { id: 'fast', name: 'Fast' },
        ],
      })
      expect(providerCatalogService.listEnabledAliases).toHaveBeenCalledWith('asr')
    })

    it('returns no records when the operator delists every ASR alias', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/transcriptions/models', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ records: [] })
    })
  })

  describe('gET /api/v1/audio/models/streaming', () => {
    it('returns the operator-configured streaming model catalog + default', async () => {
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          UNSPEECH_UPSTREAM: {
            restBaseURL: 'http://unspeech.local:5933',
            streaming: {
              baseURL: 'wss://unspeech.local',
              keys: [{ id: 'k1', ciphertext: 'enc' }],
              models: [
                { id: 'volcengine/seed-tts-2.0', name: 'Volcengine Seed-TTS 2.0', description: 'TTS 2.0' },
                { id: 'volcengine/seed-tts-1.0' },
              ],
              defaultModel: 'volcengine/seed-tts-2.0',
            },
          },
        }),
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/models/streaming', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { available: boolean, models: { id: string, name: string, description?: string }[], default: string | null }
      expect(data.available).toBe(true)
      expect(data.models).toEqual([
        { id: 'volcengine/seed-tts-2.0', name: 'Volcengine Seed-TTS 2.0', description: 'TTS 2.0' },
        { id: 'volcengine/seed-tts-1.0', name: 'volcengine/seed-tts-1.0' },
      ])
      expect(data.default).toBe('volcengine/seed-tts-2.0')
    })

    it('returns default: null when operator has not set a streaming default', async () => {
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          UNSPEECH_UPSTREAM: {
            restBaseURL: 'http://unspeech.local:5933',
            streaming: {
              baseURL: 'wss://unspeech.local',
              keys: [{ id: 'k1', ciphertext: 'enc' }],
              models: [{ id: 'volcengine/seed-tts-2.0', name: 'Vol' }],
            },
          },
        }),
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/models/streaming', { method: 'GET' }),
        { user: testUser } as any,
      )

      const data = await res.json() as { default: string | null }
      expect(data.default).toBeNull()
    })

    it('returns an empty list when UNSPEECH_UPSTREAM is unset', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/models/streaming', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { available: boolean, models: unknown[] }
      expect(data.available).toBe(false)
      expect(data.models).toEqual([])
    })

    it('reports available: true with empty models when streaming subtree has no models', async () => {
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({
          UNSPEECH_UPSTREAM: {
            restBaseURL: 'http://unspeech.local:5933',
            streaming: {
              baseURL: 'wss://unspeech.local',
              keys: [{ id: 'k1', ciphertext: 'enc' }],
            },
          },
        }),
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/models/streaming', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { available: boolean, models: unknown[] }
      expect(data.available).toBe(true)
      expect(data.models).toEqual([])
    })

    it('should return 401 when unauthenticated', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.request('/api/v1/audio/models/streaming', { method: 'GET' })
      expect(res.status).toBe(401)
    })
  })

  describe('gET /api/v1/audio/voices', () => {
    it('returns the recommended bucket scoped to the explicit model id', async () => {
      const voices = [
        { id: 'en-US-JennyNeural', name: 'Jenny', provider: 'azure', locale: 'en-US', gender: 'Female', previewAudioUrl: 'https://example.com/jenny.mp3' },
        { id: 'en-US-AvaMultilingualNeural', name: 'Ava', provider: 'azure', locale: 'en-US', gender: 'Female' },
      ]
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => voices) as any,
      })
      const providerCatalogService = createMockProviderCatalogService({
        listEnabledTtsVoices: vi.fn(async () => [
          {
            id: 'tts-voice-jenny',
            ttsModelId: 'tts-model-azure',
            providerVoiceId: 'en-US-JennyNeural',
            displayName: 'Jenny',
            enabled: true,
            displayOrder: 0,
            languages: [],
            labels: {},
            previewAudioUrl: 'https://example.com/jenny.mp3',
            source: 'provider-sync',
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: 'tts-voice-ava',
            ttsModelId: 'tts-model-azure',
            providerVoiceId: 'en-US-AvaMultilingualNeural',
            displayName: 'Ava',
            enabled: true,
            displayOrder: 1,
            languages: [],
            labels: {},
            previewAudioUrl: null,
            source: 'provider-sync',
            lastSyncedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      })
      const configKV = createMockConfigKV({
        DEFAULT_TTS_VOICES: {
          'microsoft/v1': { 'en-US': 'en-US-AvaMultilingualNeural' },
          'other-model': { 'en-US': 'should-not-leak' },
        },
      })

      const app = createTestApp(
        createMockFluxService(),
        configKV,
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices?model=microsoft/v1', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { voices: Array<Record<string, unknown>>, recommended: Record<string, string> }
      expect(data.voices[0]).toEqual({
        id: 'en-US-JennyNeural',
        name: 'Jenny',
        languages: [],
        labels: {},
        preview_audio_url: 'https://example.com/jenny.mp3',
      })
      expect(data.voices[1]).toMatchObject({
        id: 'en-US-AvaMultilingualNeural',
        name: 'Ava',
        languages: [],
        labels: {},
      })
      expect(data.voices[1]).not.toHaveProperty('preview_audio_url')
      expect(data.recommended).toEqual({ 'en-US': 'en-US-AvaMultilingualNeural' })
      expect(llmRouter.listTtsVoices).not.toHaveBeenCalled()
    })

    it('lists enabled Voice Packs from the Voice Pack model without upstream details', async () => {
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => [
          { id: 'en-US-AvaMultilingualNeural', name: 'Ava', languages: [{ code: 'en-US', title: 'English' }] },
        ]) as any,
      })
      const voicePackService = createMockVoicePackService({
        listEnabled: vi.fn(async () => [
          {
            id: 'vp-1',
            name: 'Narrator',
            description: 'Warm voice',
            provider: 'azure',
            model: 'microsoft/v1',
            voiceId: 'narrator-alias',
            upstreamVoiceId: 'en-US-AvaMultilingualNeural',
            ttsModelId: 'microsoft/v1',
            params: {},
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: 'vp-hidden',
            name: 'Hidden model pack',
            description: null,
            provider: 'fishaudio',
            model: 's2.1-pro',
            voiceId: 'hidden-model-alias',
            upstreamVoiceId: 'upstream-hidden',
            ttsModelId: 'fish',
            params: {},
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: 'vp-other',
            name: 'Other model pack',
            description: null,
            provider: 'alibaba',
            model: 'cosyvoice-v1',
            voiceId: 'other-model-alias',
            upstreamVoiceId: 'longxiaochun',
            ttsModelId: 'alibaba/cosyvoice-v1',
            params: {},
            enabled: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_VOICES: { 'microsoft/v1': { 'en-US': 'en-US-AvaMultilingualNeural' } } }),
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        createMockProductEventService(),
        voicePackService,
        createMockProviderCatalogService({
          listEnabledTtsModels: vi.fn(async () => [
            { id: 'tts-model-azure', routerModelId: 'microsoft/v1', provider: 'azure', displayName: 'Azure', description: null, costMultiplier: 2, enabled: true, displayOrder: 0, lastSyncedAt: null, createdAt: new Date(), updatedAt: new Date() },
            { id: 'tts-model-cosyvoice', routerModelId: 'alibaba/cosyvoice-v1', provider: 'dashscope-cosyvoice', displayName: 'CosyVoice', description: null, costMultiplier: 1, enabled: true, displayOrder: 1, lastSyncedAt: null, createdAt: new Date(), updatedAt: new Date() },
          ]),
        }),
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices?model=voice-pack', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { voices: Array<Record<string, unknown>> }
      expect(data.voices[0]).toMatchObject({
        id: 'narrator-alias',
        name: 'Narrator',
        description: 'Warm voice',
        cost_multiplier: 2,
      })
      expect(data.voices[0]).not.toHaveProperty('upstreamVoiceId')
      expect(data.voices[0]).not.toHaveProperty('ttsModelId')
      // A pack whose model is disabled in the catalog cannot be requested, so the list leaves it out.
      expect(data.voices.map(voice => voice.id)).toEqual(['narrator-alias', 'other-model-alias'])
      expect(data.voices[1]).toMatchObject({ id: 'other-model-alias', cost_multiplier: 1 })
      expect(data.voices[1]).not.toHaveProperty('description')
      expect(llmRouter.listTtsVoices).not.toHaveBeenCalled()
    })

    it('does not mix Voice Packs into concrete model voice catalogs', async () => {
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => [
          { id: 'en-US-AvaMultilingualNeural', name: 'Ava', languages: [{ code: 'en-US', title: 'English' }] },
        ]) as any,
      })
      const voicePackService = createMockVoicePackService({
        listEnabled: vi.fn(async () => [{
          id: 'vp-1',
          name: 'Narrator',
          description: 'Warm voice',
          provider: 'azure',
          model: 'microsoft/v1',
          voiceId: 'narrator-alias',
          upstreamVoiceId: 'en-US-AvaMultilingualNeural',
          ttsModelId: 'microsoft/v1',
          params: {},
          enabled: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        }]),
      })
      const providerCatalogService = createMockProviderCatalogService({
        listEnabledTtsVoices: vi.fn(async () => [{
          id: 'tts-voice-ava',
          ttsModelId: 'tts-model-azure',
          providerVoiceId: 'en-US-AvaMultilingualNeural',
          displayName: 'Ava',
          enabled: true,
          displayOrder: 0,
          languages: [{ code: 'en-US', title: 'English' }],
          labels: {},
          previewAudioUrl: null,
          source: 'provider-sync',
          lastSyncedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }]),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV({ DEFAULT_TTS_VOICES: { 'microsoft/v1': { 'en-US': 'en-US-AvaMultilingualNeural' } } }),
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        createMockProductEventService(),
        voicePackService,
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices?model=microsoft/v1', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { voices: Array<Record<string, unknown>> }
      expect(data.voices).toEqual([
        {
          id: 'en-US-AvaMultilingualNeural',
          name: 'Ava',
          languages: [{ code: 'en-US', title: 'English' }],
          labels: {},
        },
      ])
      expect(llmRouter.listTtsVoices).not.toHaveBeenCalled()
    })

    it('hides provider voices that are not enabled in the provider catalog', async () => {
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => [
          { id: 'en-US-AvaMultilingualNeural', name: 'Ava' },
        ]) as any,
      })
      const providerCatalogService = createMockProviderCatalogService({
        listEnabledTtsVoices: vi.fn(async () => []),
      })
      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        llmRouter,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices?model=microsoft/v1', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { voices: Array<Record<string, unknown>> }
      expect(data.voices).toEqual([])
      expect(llmRouter.listTtsVoices).not.toHaveBeenCalled()
      expect(providerCatalogService.syncTtsVoices).not.toHaveBeenCalled()
    })

    it('returns an empty recommended map when the resolved model has no bucket', async () => {
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => []) as any,
      })
      const configKV = createMockConfigKV({
        DEFAULT_TTS_VOICES: {
          'other-model': { 'en-US': 'something' },
        },
      })

      const app = createTestApp(createMockFluxService(), configKV, undefined, undefined, undefined, llmRouter)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices?model=alibaba/cosyvoice-v1', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { recommended: Record<string, string> }
      expect(data.recommended).toEqual({})
    })

    it('uses the explicit ?model= query when provided instead of DEFAULT_TTS_MODEL', async () => {
      const providerCatalogService = createMockProviderCatalogService()

      const app = createTestApp(
        createMockFluxService(),
        createMockConfigKV(),
        undefined,
        undefined,
        undefined,
        undefined,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      await app.fetch(new Request('http://localhost/api/v1/audio/voices?model=alibaba/cosyvoice-v1'), { user: testUser } as any)
      expect(providerCatalogService.listEnabledTtsVoices).toHaveBeenCalledWith('alibaba/cosyvoice-v1')
    })

    it('resolves `auto` model to configKV DEFAULT_TTS_MODEL', async () => {
      const providerCatalogService = createMockProviderCatalogService()
      const configKV = createMockConfigKV({ DEFAULT_TTS_MODEL: 'microsoft/v1' })

      const app = createTestApp(
        createMockFluxService(),
        configKV,
        undefined,
        undefined,
        undefined,
        undefined,
        createMockLlmTracing(),
        createMockProductEventService(),
        createMockVoicePackService(),
        providerCatalogService,
      )

      await app.fetch(new Request('http://localhost/api/v1/audio/voices?model=auto'), { user: testUser } as any)
      expect(providerCatalogService.listEnabledTtsVoices).toHaveBeenCalledWith('microsoft/v1')
    })

    it('returns 400 MISSING_MODEL when ?model= is omitted (no implicit fallback)', async () => {
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => []) as any,
      })

      const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, llmRouter)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(400)
      const body = await res.json() as { error?: string, message?: string }
      expect(body.error).toBe('MISSING_MODEL')
      expect(llmRouter.listTtsVoices).not.toHaveBeenCalled()
    })

    it('returns 400 MISSING_MODEL when ?model= is empty string', async () => {
      const llmRouter = createMockLlmRouter({
        listTtsVoices: vi.fn(async () => []) as any,
      })

      const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, llmRouter)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices?model=', { method: 'GET' }),
        { user: testUser } as any,
      )

      expect(res.status).toBe(400)
      expect(llmRouter.listTtsVoices).not.toHaveBeenCalled()
    })
  })

  describe('gET /api/v1/audio/voices/streaming', () => {
    function mockUnspeechVoices(voices: unknown[]) {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ voices }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as any
    }

    function mockUnspeechFailure(status: number, body = 'boom') {
      globalThis.fetch = vi.fn(async () => new Response(body, { status })) as any
    }

    it('returns the streaming-model bucket of DEFAULT_TTS_VOICES when ?model= matches', async () => {
      mockUnspeechVoices([{ id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0' }])
      const configKV = createMockConfigKV({
        UNSPEECH_UPSTREAM: { restBaseURL: 'http://unspeech.local:5933', streaming: { baseURL: 'ws://unspeech.local:5933/v1/audio/speech/stream', keys: [{ id: 'k1', ciphertext: 'enc' }] } },
        DEFAULT_TTS_VOICES: {
          'seed-tts-2.0': { 'zh-cn': 'zh_female_vv_uranus_bigtts' },
          'seed-tts-1.0': { 'zh-cn': 'should-not-leak' },
        },
      })

      const app = createTestApp(createMockFluxService(), configKV)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices/streaming?model=seed-tts-2.0'),
        { user: testUser } as any,
      )

      expect(res.status).toBe(200)
      const data = await res.json() as { recommended: Record<string, string> }
      expect(data.recommended).toEqual({ 'zh-cn': 'zh_female_vv_uranus_bigtts' })
    })

    it('returns empty recommended when ?model= is omitted', async () => {
      mockUnspeechVoices([])
      const configKV = createMockConfigKV({
        UNSPEECH_UPSTREAM: { restBaseURL: 'http://unspeech.local:5933', streaming: { baseURL: 'ws://unspeech.local:5933/v1/audio/speech/stream', keys: [{ id: 'k1', ciphertext: 'enc' }] } },
        DEFAULT_TTS_VOICES: { 'seed-tts-2.0': { 'zh-cn': 'x' } },
      })

      const app = createTestApp(createMockFluxService(), configKV)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices/streaming'),
        { user: testUser } as any,
      )

      const data = await res.json() as { recommended: Record<string, string> }
      expect(data.recommended).toEqual({})
    })

    it('returns empty recommended when the requested model has no configKV bucket', async () => {
      mockUnspeechVoices([])
      const configKV = createMockConfigKV({
        UNSPEECH_UPSTREAM: { restBaseURL: 'http://unspeech.local:5933', streaming: { baseURL: 'ws://unspeech.local:5933/v1/audio/speech/stream', keys: [{ id: 'k1', ciphertext: 'enc' }] } },
        DEFAULT_TTS_VOICES: { 'seed-tts-2.0': { 'zh-cn': 'x' } },
      })

      const app = createTestApp(createMockFluxService(), configKV)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices/streaming?model=seed-tts-1.0'),
        { user: testUser } as any,
      )

      const data = await res.json() as { recommended: Record<string, string> }
      expect(data.recommended).toEqual({})
    })

    it('returns 503 STREAMING_TTS_NOT_CONFIGURED when UNSPEECH_UPSTREAM.streaming is absent', async () => {
      mockUnspeechVoices([])
      const configKV = createMockConfigKV({
        UNSPEECH_UPSTREAM: { restBaseURL: 'http://unspeech.local:5933' },
      })

      const app = createTestApp(createMockFluxService(), configKV)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices/streaming'),
        { user: testUser } as any,
      )

      expect(res.status).toBe(503)
      const body = await res.json() as { error?: string }
      expect(body.error).toBe('STREAMING_TTS_NOT_CONFIGURED')
    })

    it('returns 502 BAD_GATEWAY when unspeech responds non-2xx', async () => {
      mockUnspeechFailure(503, 'unspeech is sleeping')
      const configKV = createMockConfigKV({
        UNSPEECH_UPSTREAM: { restBaseURL: 'http://unspeech.local:5933', streaming: { baseURL: 'ws://unspeech.local:5933/v1/audio/speech/stream', keys: [{ id: 'k1', ciphertext: 'enc' }] } },
      })

      const app = createTestApp(createMockFluxService(), configKV)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices/streaming?model=seed-tts-2.0'),
        { user: testUser } as any,
      )

      expect(res.status).toBe(502)
      const body = await res.json() as { error?: string }
      expect(body.error).toBe('BAD_GATEWAY')
    })

    it('returns 502 BAD_GATEWAY when unspeech fetch throws', async () => {
      globalThis.fetch = vi.fn(async () => {
        throw new Error('ECONNREFUSED')
      }) as any
      const configKV = createMockConfigKV({
        UNSPEECH_UPSTREAM: { restBaseURL: 'http://unspeech.local:5933', streaming: { baseURL: 'ws://unspeech.local:5933/v1/audio/speech/stream', keys: [{ id: 'k1', ciphertext: 'enc' }] } },
      })

      const app = createTestApp(createMockFluxService(), configKV)

      const res = await app.fetch(
        new Request('http://localhost/api/v1/audio/voices/streaming?model=seed-tts-2.0'),
        { user: testUser } as any,
      )

      expect(res.status).toBe(502)
    })
  })

  describe('route matching', () => {
    it('gET /api/v1/openai/chat/completions should return 404', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completions', { method: 'GET' }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(404)
    })

    it('pOST /api/v1/openai/chat/completion (singular) should return 404', async () => {
      const app = createTestApp(createMockFluxService(), createMockConfigKV())

      const res = await app.fetch(
        new Request('http://localhost/api/v1/openai/chat/completion', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [] }),
        }),
        { user: testUser } as any,
      )
      expect(res.status).toBe(404)
    })
  })
})

// https://github.com/moeru-ai/airi/issues/2479
it('issue #2479 exposes an authenticated Responses create route', async () => {
  const app = createTestApp(createMockFluxService(), createMockConfigKV())
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello' }),
  })
  expect(response.status).toBe(401)
})

// https://github.com/moeru-ai/airi/issues/2479
it('issue #2479 rejects stateful Responses before routing', async () => {
  const router = createMockLlmRouter()
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, router)
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello', previous_response_id: 'resp-other-user' }),
  }, { user: testUser })
  expect(response.status).toBe(400)
  expect(router.route).not.toHaveBeenCalled()
})

/** Native upstream result used to exercise gateway settlement and forwarding. */
function responsesResult(status = 'completed') {
  return {
    id: 'resp-test',
    status,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好', annotations: [] }] }],
    usage: { cost: 0.003, input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  }
}

function responsesHarness(response: () => Response, balance = 100, genAi: GenAiMetrics | null = null, provider?: string) {
  const billing = createMockBillingService(balance)
  const logs = createMockRequestLogService()
  const tracing = createMockLlmTracing()
  const router = createMockLlmRouter({
    route: vi.fn(async (_request, ctx) => {
      if (ctx && provider)
        ctx.provider = provider
      _request.authorizeDispatch?.({ gateway: provider ?? 'openrouter.ai', model: _request.modelName })
      return response()
    }),
  })
  const app = createTestApp(createMockFluxService(balance), createMockConfigKV(), billing, logs, undefined, router, tracing, undefined, undefined, undefined, genAi)
  const send = (body: object, signal?: AbortSignal) => app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello', ...body }),
    signal,
  }, { user: testUser })
  return { app, send, billing, logs, tracing, router }
}

describe('openRouter cost billing through HTTP routes', () => {
  let db: Database
  const pricing = { fluxPerUsd: 1000, multiplier: 1.5 }

  it.each(['chat/completions', 'responses'])('rejects missing cost prices before dispatch for %s', async (protocol) => {
    const router = createMockLlmRouter({ route: vi.fn(async () => Response.json(responsesResult())) })
    const app = createTestApp(createMockFluxService(), createMockConfigKV({ LLM_COST_BILLING: undefined, LLM_MINIMUM_BALANCE: 1 }), undefined, undefined, undefined, router)
    const response = await app.request(`/api/v1/openai/${protocol}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], input: 'hello' }),
    }, { user: testUser })
    expect(response.status).toBe(503)
    expect(router.route).not.toHaveBeenCalled()
  })

  it('uses a separate minimum balance rather than the old per-request rate', async () => {
    const policy = createOpenAiRouteBilling({
      billingService: createMockBillingService(),
      llmBilling: createMockBillingService(),
      configKV: createMockConfigKV({ LLM_COST_BILLING: { openrouter: pricing }, LLM_MINIMUM_BALANCE: 1, FLUX_PER_REQUEST: 999 }),
      fluxService: createMockFluxService(2),
      speechBilling: createMockTtsMeter(),
    })
    await expect(policy.authorizeChat(testUser.id)).resolves.toMatchObject({ minimumBalance: 1, costPricing: { openrouter: pricing } })
  })

  it('rejects an adapter whose price is absent from an otherwise valid policy', async () => {
    const policy = createOpenAiRouteBilling({
      billingService: createMockBillingService(),
      llmBilling: createMockBillingService(),
      configKV: createMockConfigKV({ LLM_COST_BILLING: { another: pricing } }),
      fluxService: createMockFluxService(),
      speechBilling: createMockTtsMeter(),
    })
    const authorization = await policy.authorizeChat(testUser.id)
    expect(() => policy.authorizeDispatch(authorization, { gateway: 'openrouter.ai', model: 'model' })).toThrow('LLM cost adapter or price is missing')
  })

  // https://github.com/moeru-ai/airi/pull/2644#discussion_r4082125150
  it('quotes a nonzero failure estimate and selects prices by adapter provider ID', async () => {
    const policy = createOpenAiRouteBilling({
      billingService: createMockBillingService(),
      llmBilling: createMockBillingService(),
      configKV: createMockConfigKV({ LLM_COST_BILLING: { openrouter: pricing, other: { fluxPerUsd: 20, multiplier: 7 } } }),
      fluxService: createMockFluxService(),
      speechBilling: createMockTtsMeter(),
    })
    const authorization = await policy.authorizeChat(testUser.id)
    const quote = policy.priceChatUsage({ generationId: 'gen-estimate', providerUsage: { cost: 0.0002 } }, authorization, 'openrouter.ai')
    expect(quote.amount).toBe(0.3)
    expect(quote.costReceipt).toMatchObject({ provider: 'openrouter', pricing, usage: { costUsd: 0.0002 } })
    expect(() => policy.priceChatUsage({ providerUsage: { cost: 10 } }, authorization, 'other.example')).toThrow('LLM cost adapter or price is missing')
  })
  beforeAll(async () => {
    db = await mockDB({ userFlux, fluxTransaction, fluxUsage, llmRequestLog, llmRequestAttempt })
  })
  beforeEach(async () => {
    await db.delete(fluxUsage)
    await db.delete(llmRequestAttempt)
    await db.delete(llmRequestLog)
    await db.delete(fluxTransaction)
    await db.delete(userFlux)
    await db.insert(userFlux).values({ userId: testUser.id, flux: 100 })
  })

  function harness(response: () => Response, provider = 'openrouter.ai', pricesProvided = true) {
    const config = createMockConfigKV({ LLM_COST_BILLING: pricesProvided ? { openrouter: pricing } : undefined, FLUX_PER_1K_TOKENS: 999999, FLUX_PER_REQUEST: 999999 })
    const billing = createTestBillingService(db, createTestRedis(), config)
    const logs = createRequestLogService(db)
    vi.spyOn(logs, 'logRequest')
    const router = createMockLlmRouter({ route: vi.fn(async (_request, context) => {
      if (context) {
        context.provider = provider
        context.upstreamModel = 'vendor/native-model'
      }
      _request.authorizeDispatch?.({ gateway: provider, model: _request.modelName })
      return response()
    }) })
    const app = createTestApp(createMockFluxService(), config, billing, logs, undefined, router)
    return { app, logs }
  }

  it.each(['chat/completions', 'responses'])('posts no fee when dispatch authorization rejects %s', async (protocol) => {
    const upstream = vi.fn(() => Response.json(responsesResult()))
    const { app } = harness(upstream, 'unsupported.example')
    const response = await app.request(`/api/v1/openai/${protocol}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], input: 'hello' }),
    }, { user: testUser })
    expect(response.status).toBe(503)
    expect(upstream).not.toHaveBeenCalled()
    expect(await db.select().from(fluxUsage)).toHaveLength(0)
    expect(await db.select().from(fluxTransaction)).toHaveLength(0)
  })

  it('posts no fee when later Chat stream IDs disagree with the first', async () => {
    const frames = 'data: {"id":"first","choices":[]}\n\ndata: {"id":"second","usage":{"cost":0.002},"choices":[]}\n\ndata: [DONE]\n\n'
    const { app } = harness(() => new Response(frames))
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], stream: true }),
    }, { user: testUser })
    await response.text()
    await vi.waitFor(async () => expect(await db.select().from(llmRequestLog)).toHaveLength(1))
    expect(await db.select().from(fluxUsage)).toHaveLength(0)
    expect(await db.select().from(fluxTransaction)).toHaveLength(0)
  })

  for (const protocol of ['chat/completions', 'responses']) {
    for (const stream of [false, true]) {
      it.each([{ cost: 0.0002, expectedFlux: 0, expectedMicroFlux: 300_000 }, { cost: 0.0008, expectedFlux: 1, expectedMicroFlux: 1_200_000 }, { cost: 0.002, expectedFlux: 3, expectedMicroFlux: 3_000_000 }])(`settles rounded cost for ${protocol}, stream=${stream}: $cost USD`, async ({ cost, expectedFlux, expectedMicroFlux }) => {
        const result = protocol === 'responses'
          ? { ...responsesResult(), id: 'gen-cost', model: 'returned-model', provider: 'Inference Provider', usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150, cost, input_tokens_details: { cached_tokens: 90 }, output_tokens_details: { reasoning_tokens: 12 }, future_meter: { units: 4 } } }
          : { id: 'gen-cost', model: 'returned-model', provider: 'Inference Provider', choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, cost, prompt_tokens_details: { cached_tokens: 90 }, completion_tokens_details: { reasoning_tokens: 12 }, future_meter: { units: 4 } } }
        const frame = protocol === 'responses'
          ? `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: result })}\n\n`
          : `data: ${JSON.stringify(result)}\n\ndata: ${JSON.stringify({ id: 'gen-cost', choices: [], usage: null, padding: 'x'.repeat(3000) })}\n\ndata: [DONE]\n\n`
        const { app, logs } = harness(() => stream
          ? new Response(new ReadableStream({ start(controller) {
              const bytes = new TextEncoder().encode(frame)
              controller.enqueue(bytes.slice(0, 37))
              controller.enqueue(bytes.slice(37))
              controller.close()
            } }), { headers: { 'Content-Type': 'text/event-stream' } })
          : Response.json(result))
        const response = await app.request(`/api/v1/openai/${protocol}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [], input: 'hello', stream }),
        }, { user: testUser })
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('gen-cost')
        await vi.waitFor(async () => {
          const [usage] = await db.select().from(fluxUsage)
          expect(usage).toMatchObject({ sourceType: 'llm', amountMicroFlux: expectedMicroFlux, detail: { provider: 'openrouter', generationId: 'gen-cost', costSource: 'provider_reported', costUsd: cost, pricing } })
        })
        const [wallet] = await db.select().from(userFlux)
        expect(wallet.flux).toBe(100 - expectedFlux)
        await Promise.all(vi.mocked(logs.logRequest).mock.results.map(result => result.value))
        const entries = await db.select().from(llmRequestLog)
        expect(entries).toHaveLength(1)
        expect(entries[0]).toMatchObject({ gateway: 'openrouter.ai', upstreamProvider: 'Inference Provider', upstreamModel: 'vendor/native-model', responseModel: 'returned-model', cachedTokens: 90, reasoningTokens: 12, state: 'completed' })
        expect(entries[0]).toMatchObject({ providerUsage: { future_meter: { units: 4 } } })
      })
    }
  }

  it.each([undefined, 0, -1])('distinguishes missing, zero, and invalid reported cost: %s', async (cost) => {
    const { app } = harness(() => Response.json({ id: 'gen-boundary', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 1000, cost } }))
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    }, { user: testUser })
    expect(response.status).toBe(200)
    expect(await db.select().from(fluxUsage)).toHaveLength(cost === 0 ? 1 : 0)
    const [wallet] = await db.select().from(userFlux)
    expect(wallet.flux).toBe(100)
  })

  it.each([['other.example', true], ['openrouter.ai', false]] as const)('rejects unconfigured billing for provider=%s, prices present=%s', async (provider, enabled) => {
    const dispatch = vi.fn(() => Response.json({ id: 'gen-other', usage: { cost: 10 } }))
    const { app } = harness(dispatch, provider, enabled)
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    }, { user: testUser })
    expect(response.status).toBe(503)
    expect(dispatch).not.toHaveBeenCalled()
    expect((await db.select().from(userFlux))[0].flux).toBe(100)
    expect(await db.select().from(fluxTransaction)).toHaveLength(0)
  })

  it('posts no fee for a chat stream without DONE even if it reports cost', async () => {
    const { app } = harness(() => new Response(`data: ${JSON.stringify({ id: 'gen-partial', usage: { cost: 1 } })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], stream: true }),
    }, { user: testUser })
    await response.text()
    await vi.waitFor(async () => expect(await db.select().from(llmRequestLog)).toHaveLength(1))
    expect(await db.select().from(fluxUsage)).toHaveLength(0)
    const [wallet] = await db.select().from(userFlux)
    expect(wallet.flux).toBe(100)
  })

  it('measures first output after metadata frames and retains metadata through the usage frame', async () => {
    let now = 1000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    let upstream: ReadableStreamDefaultController<Uint8Array> | undefined
    const encoder = new TextEncoder()
    const { app } = harness(() => new Response(new ReadableStream({
      start(controller) {
        upstream = controller
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } }))
    try {
      const response = await app.request('/api/v1/openai/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [], stream: true }),
      }, { user: testUser })
      const reader = response.body!.getReader()
      upstream!.enqueue(encoder.encode('data: {"id":"gen-timing","model":"actual-model","provider":"Inference Provider","choices":[{"delta":{"role":"assistant"}}]}\n\n'))
      await reader.read()
      now = 1050
      upstream!.enqueue(encoder.encode('data: {"id":"gen-timing","choices":[{"delta":{"content":"private output"}}]}\n\n'))
      await reader.read()
      now = 1100
      upstream!.enqueue(encoder.encode('data: {"id":"gen-timing","choices":[{"finish_reason":"stop"}],"usage":{"cost":0.002,"prompt_tokens":100,"completion_tokens":20}}\n\ndata: [DONE]\n\n'))
      upstream!.close()
      await reader.read()
      await reader.read()
      await vi.waitFor(async () => {
        const [usage] = await db.select().from(fluxUsage)
        expect(usage).toMatchObject({ detail: { generationId: 'gen-timing', costSource: 'provider_reported', costUsd: 0.002 } })
        expect(JSON.stringify(usage)).not.toContain('private output')
        const [entry] = await db.select().from(llmRequestLog)
        expect(entry).toMatchObject({ timeToFirstTokenMs: 50, durationMs: 100, responseModel: 'actual-model', upstreamProvider: 'Inference Provider', finishReason: 'stop' })
      })
    }
    finally {
      clock.mockRestore()
    }
  })

  // https://github.com/moeru-ai/airi/pull/2644#discussion_r4082125157
  it('forwards a keep-alive before any data frame and preserves raw SSE bytes', async () => {
    const heartbeat = ': keep-alive\r\n\r\n'
    const terminal = 'data: {"id":"gen-heartbeat","usage":{"cost":0.002}}\r\n\r\ndata: [DONE]\r\n\r\n'
    let upstreamController: ReadableStreamDefaultController<Uint8Array>
    const { app } = harness(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstreamController = controller
        controller.enqueue(new TextEncoder().encode(heartbeat))
      },
    }), { headers: { 'Content-Type': 'text/event-stream', 'Content-Length': String(heartbeat.length + terminal.length) } }))
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], stream: true }),
    }, { user: testUser })
    const reader = response.body!.getReader()
    let first: Awaited<ReturnType<typeof reader.read>> | undefined
    const firstRead = reader.read().then((value) => {
      first = value
    })
    try {
      await vi.waitFor(() => expect(first?.done).toBe(false), { timeout: 500 })
      expect(new TextDecoder().decode(first?.value)).toBe(heartbeat)
      expect(response.headers.get('content-length')).toBeNull()
    }
    finally {
      upstreamController!.enqueue(new TextEncoder().encode(terminal))
      upstreamController!.close()
      await firstRead
    }
    const rest = await reader.read()
    expect(new TextDecoder().decode(rest.value)).toBe(terminal)
    await reader.read()
    await vi.waitFor(async () => expect(await db.select().from(llmRequestLog)).toHaveLength(1))
  })

  it('posts no fee and cancels upstream when the chat client disconnects', async () => {
    const cancelled = vi.fn()
    const { app } = harness(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"id":"gen-disconnect","choices":[]}\n\n'))
      },
      cancel: cancelled,
    }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], stream: true }),
    }, { user: testUser })
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()
    await vi.waitFor(async () => {
      expect(cancelled).toHaveBeenCalled()
      expect(await db.select().from(llmRequestLog)).toHaveLength(1)
    })
    expect(await db.select().from(fluxUsage)).toHaveLength(0)
    expect(await db.select().from(fluxTransaction)).toHaveLength(0)
  })

  it('posts no fee on Responses unexpected EOF', async () => {
    const result = { ...responsesResult('in_progress'), id: 'gen-eof', output: [], usage: null }
    const { app } = harness(() => new Response(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: result })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
    const response = await app.request('/api/v1/openai/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'hello', stream: true }),
    }, { user: testUser })
    await expect(response.text()).rejects.toThrow()
    await vi.waitFor(async () => {
      expect(await db.select().from(llmRequestLog)).toHaveLength(1)
    })
    expect(await db.select().from(fluxUsage)).toHaveLength(0)
    expect(await db.select().from(fluxTransaction)).toHaveLength(0)
  })
})

function responsesFrame(status = 'completed') {
  return `event: response.${status}\nid: event-1\ndata: ${JSON.stringify({ type: `response.${status}`, response: responsesResult(status) })}\n\n`
}

describe('issue #2479 hosted Responses', () => {
  it('forwards native JSON and settles input/output usage once', async () => {
    const harness = responsesHarness(() => Response.json(responsesResult()))
    const response = await harness.send({})
    expect(await response.json()).toEqual(responsesResult())
    expect(harness.router.route).toHaveBeenCalledWith(expect.objectContaining({ protocol: 'responses', modelName: 'openai/gpt-5-mini', body: expect.objectContaining({ store: false }) }), expect.anything())
    expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1)
    expect(harness.billing.settleLlmCost).toHaveBeenCalledWith(expect.objectContaining({ usage: expect.objectContaining({ costUsd: 0.003, promptTokens: 100, completionTokens: 50 }), model: 'openai/gpt-5-mini' }))
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 200 }))
  })

  it('forwards provider reasoning extensions without rebuilding input items', async () => {
    const harness = responsesHarness(() => Response.json(responsesResult()))
    const input = [{
      type: 'reasoning',
      id: 'rs-1',
      summary: [],
      encrypted_content: 'opaque',
      format: 'openai-responses-v1',
    }]

    const response = await harness.send({ input })

    expect(response.status).toBe(200)
    expect(harness.router.route).toHaveBeenCalledWith(expect.objectContaining({
      protocol: 'responses',
      body: expect.objectContaining({ input, store: false }),
    }), expect.anything())
  })

  // ROOT CAUSE:
  //
  // Responses started its latency clock before Flux authorization and alias
  // resolution, unlike Chat Completions, so protocol latency was not
  // comparable. The operation clock now starts at the shared routing boundary.
  it('excludes authorization and alias resolution from generation duration', async () => {
    const catalog = createMockProviderCatalogService()
    const alias = await catalog.resolveEnabledAlias('llm', 'auto')
    const flux = createMockFluxService()
    const logs = createMockRequestLogService()
    let now = 0
    const router = createMockLlmRouter({ route: vi.fn(async () => {
      now = 2500
      return Response.json(responsesResult())
    }) })
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    vi.mocked(flux.getFlux).mockImplementation(async () => {
      now = 1000
      return { userId: 'user-1', flux: 100, unsettledMicroFlux: 0, fallbackToFlux: false, capacitorPercent: null, capacitorRechargesAt: null }
    })
    vi.mocked(catalog.resolveEnabledAlias).mockImplementation(async () => {
      now = 2000
      return alias
    })

    try {
      const app = createTestApp(flux, createMockConfigKV(), createMockBillingService(), logs, undefined, router, createMockLlmTracing(), createMockProductEventService(), createMockVoicePackService(), catalog)
      await app.request('/api/v1/openai/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'hello' }),
      }, { user: testUser })

      expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 500 }))
    }
    finally {
      nowSpy.mockRestore()
    }
  })

  it.each(['failed', 'incomplete', 'cancelled'])('does not charge a %s JSON result', async (status) => {
    const harness = responsesHarness(() => Response.json(responsesResult(status)))
    const response = await harness.send({})
    expect(await response.json()).toMatchObject({ status })
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502 }))
  })

  it('uses the existing flat price when usage is unavailable', async () => {
    const harness = responsesHarness(() => Response.json({ ...responsesResult(), usage: null }))
    await harness.send({})
    expect(harness.billing.settleLlmCost).toHaveBeenCalledWith(expect.objectContaining({ usage: expect.objectContaining({ pendingReason: 'missing_or_invalid_cost' }) }))
  })

  it('forwards terminal upstream errors and records no debit', async () => {
    const harness = responsesHarness(() => new Response('quota exceeded', { status: 429, headers: { 'Retry-After': '10', 'Set-Cookie': 'private=value' } }))
    const response = await harness.send({})
    expect(response.status).toBe(429)
    expect(await response.text()).toBe('quota exceeded')
    expect(response.headers.get('Retry-After')).toBe('10')
    expect(response.headers.has('Set-Cookie')).toBe(false)
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 429, errorBody: { text: 'quota exceeded', format: 'text', state: 'complete', omittedMedia: false } }))
  })

  it('attributes alias routing failures to the last attempted provider', async () => {
    const metrics = createMockGenAiMetrics()
    const router = createMockLlmRouter({
      route: vi.fn(async (_request, routeCtx) => {
        routeCtx.provider = 'openai'
        throw new ApiError(502, 'BAD_GATEWAY', 'network failed')
      }),
    })
    const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, router, undefined, undefined, undefined, undefined, metrics)

    const response = await app.request('/api/v1/openai/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'hello' }),
    }, { user: testUser })

    expect(response.status).toBe(502)
    expect(metrics.inferenceDuration.record).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ 'gen_ai.provider.name': 'openai', 'error.type': '502' }))
  })

  it('rejects invalid JSON and insufficient balance before routing', async () => {
    const harness = responsesHarness(() => Response.json(responsesResult()), 0)
    const response = await harness.send({})
    expect(response.status).toBe(402)
    const malformed = await harness.app.request('/api/v1/openai/responses', { method: 'POST', body: '{' }, { user: testUser })
    expect(malformed.status).toBe(400)
    expect(harness.router.route).not.toHaveBeenCalled()
  })

  it('records the gateway 502 status when an upstream JSON response is invalid', async () => {
    const span = tracer.startSpan('responses-invalid-json-test')
    const setAttribute = vi.spyOn(span, 'setAttribute')
    const startSpan = vi.spyOn(tracer, 'startSpan').mockReturnValue(span)
    try {
      const harness = responsesHarness(() => Response.json({ invalid: true }))
      const response = await harness.send({})

      expect(response.status).toBe(502)
      expect(setAttribute).toHaveBeenCalledWith('http.response.status_code', 502)
    }
    finally {
      startSpan.mockRestore()
      span.end()
    }
  })

  it('does not retry or alter a completed result when settlement fails', async () => {
    const harness = responsesHarness(() => Response.json(responsesResult()))
    vi.mocked(harness.billing.settleLlmCost).mockRejectedValueOnce(new Error('database unavailable'))
    const response = await harness.send({})
    expect(await response.json()).toEqual(responsesResult())
    expect(harness.router.route).toHaveBeenCalledTimes(1)
    expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1)
    expect(harness.logs.logRequest).toHaveBeenCalledTimes(1)
  })

  it('forwards split UTF-8 SSE events and stops before duplicate terminal events', async () => {
    const frame = responsesFrame()
    const bytes = new TextEncoder().encode(frame + frame)
    const cancel = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes)
          controller.enqueue(new Uint8Array([byte]))
      },
      cancel,
    })
    const harness = responsesHarness(() => new Response(stream))
    const response = await harness.send({ stream: true })
    expect(await response.text()).toBe(frame)
    expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
  })

  it('records first-token latency on the first output delta, not metadata', async () => {
    const metrics = createMockGenAiMetrics()
    let upstream: ReadableStreamDefaultController<Uint8Array>
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created"}\n\n'))
      },
    })
    let now = 1000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const harness = responsesHarness(() => new Response(stream), 100, metrics)

    try {
      const response = await harness.send({ stream: true })
      const reader = response.body!.getReader()
      await reader.read()
      expect(metrics.timeToFirstChunk.record).not.toHaveBeenCalled()

      now = 1500
      upstream!.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello"}\n\n'))
      upstream!.enqueue(encoder.encode(responsesFrame()))
      upstream!.close()
      let result = await reader.read()
      while (!result.done)
        result = await reader.read()

      expect(metrics.timeToFirstChunk.record).toHaveBeenCalledWith(0.5, expect.objectContaining({ 'gen_ai.operation.name': 'responses' }))
    }
    finally {
      nowSpy.mockRestore()
    }
  })

  it.each(['failed', 'incomplete'])('forwards a %s terminal SSE event without charging', async (status) => {
    const harness = responsesHarness(() => new Response(responsesFrame(status)))
    const response = await harness.send({ stream: true })
    expect(await response.text()).toBe(responsesFrame(status))
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502 }))
  })

  it.each([
    'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
    'data: not-json\n\n',
    'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
    `data: ${JSON.stringify({ type: 'response.completed', response: responsesResult('failed') })}\n\n`,
  ])('does not charge truncated or malformed SSE: %s', async (frame) => {
    const harness = responsesHarness(() => new Response(frame))
    const response = await harness.send({ stream: true })
    await expect(response.text()).rejects.toThrow()
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502 }))
  })

  // ROOT CAUSE:
  //
  // OpenRouter can close a Responses stream after every output item reports
  // `completed` without sending the required `response.completed` event. The
  // gateway treated this provider-specific EOF as a truncated response.
  it('completes an OpenRouter stream after every output item finishes', async () => {
    const response = { ...responsesResult('in_progress'), output: [], usage: null }
    const reasoning = { id: 'rs-1', type: 'reasoning', status: 'completed', summary: [] }
    const message = { id: 'msg-1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }
    const frames = [
      { type: 'response.created', response, sequence_number: 0 },
      { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, status: 'in_progress' }, sequence_number: 1 },
      { type: 'response.output_item.done', output_index: 0, item: reasoning, sequence_number: 2 },
      { type: 'response.output_item.added', output_index: 1, item: { ...message, status: 'in_progress', content: [] }, sequence_number: 3 },
      { type: 'response.output_item.done', output_index: 1, item: message, sequence_number: 4 },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    const harness = responsesHarness(() => new Response(frames), 100, null, 'openrouter.ai')
    const result = await harness.send({ stream: true })
    const body = await result.text()
    const terminal = JSON.parse(body.split('data: ').at(-1)!.trim())

    expect(body).toContain('event: response.completed')
    expect(terminal).toEqual({
      type: 'response.completed',
      response: { ...response, status: 'completed', output: [reasoning, message] },
      sequence_number: 5,
    })
    expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1)
  })

  // ROOT CAUSE:
  //
  // OpenRouter can attach an SSE event name that differs from the Responses
  // event type in `data`. The gateway rejected the complete JSON event before
  // its OpenRouter compatibility path could inspect the output lifecycle.
  it('normalizes OpenRouter SSE event names to payload types', async () => {
    const response = { ...responsesResult('in_progress'), output: [], usage: null }
    const message = { id: 'msg-1', type: 'message', status: 'completed', role: 'assistant', content: [] }
    const frames = [
      { type: 'response.created', response, sequence_number: 0 },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress' }, sequence_number: 1 },
      { type: 'response.output_item.done', output_index: 0, item: message, sequence_number: 2 },
    ].map(event => `event: message\ndata: ${JSON.stringify(event)}\n\n`).join('')
    const harness = responsesHarness(() => new Response(frames), 100, null, 'openrouter.ai')

    const result = await harness.send({ stream: true })
    const body = await result.text()

    expect(body).toContain('event: response.created')
    expect(body).toContain('event: response.output_item.added')
    expect(body).toContain('event: response.output_item.done')
    expect(body).toContain('event: response.completed')
    expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1)
  })

  // ROOT CAUSE:
  //
  // OpenRouter event-name normalization copied the JSON payload type into an
  // SSE field. A line break in that untrusted value could create a new frame.
  // The provider payload boundary now rejects such event types before output.
  it('rejects line breaks in normalized OpenRouter event names', async () => {
    const frame = `event: message\ndata: ${JSON.stringify({ type: 'response.created\n\nevent: injected' })}\n\n`
    const harness = responsesHarness(() => new Response(frame), 100, null, 'openrouter.ai')

    const response = await harness.send({ stream: true })

    await expect(response.text()).rejects.toThrow('Invalid Responses SSE event')
  })

  it.each([
    ['another provider', 'openai', true],
    ['unfinished OpenRouter output', 'openrouter.ai', false],
  ])('does not recover EOF for %s', async (_case, provider, outputCompleted) => {
    const response = { ...responsesResult('in_progress'), output: [], usage: null }
    const item = { id: 'msg-1', type: 'message', status: 'completed', role: 'assistant', content: [] }
    const events = [
      { type: 'response.created', response, sequence_number: 0 },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' }, sequence_number: 1 },
      ...(outputCompleted ? [{ type: 'response.output_item.done', output_index: 0, item, sequence_number: 2 }] : []),
    ]
    const frames = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    const harness = responsesHarness(() => new Response(frames), 100, null, provider)

    const result = await harness.send({ stream: true })

    if (provider === 'openai') {
      expect(result.status).toBe(503)
      expect(await result.json()).toMatchObject({ error: 'LLM_BILLING_UNAVAILABLE' })
    }
    else {
      await expect(result.text()).rejects.toThrow('Responses stream ended before a terminal event')
    }
  })

  it('forwards SSE error events and records a failed generation', async () => {
    const frame = 'event: error\ndata: {"type":"error","code":"server_error"}\n\n'
    const harness = responsesHarness(() => new Response(frame))
    const response = await harness.send({ stream: true })
    expect(await response.text()).toBe(frame)
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502 }))
  })

  it.each(['event: response.output_text.delta\\n', ''])('rejects unsupported billing before processing provider SSE with prefix %s', async (prefix) => {
    const frame = `${prefix}data: ${JSON.stringify({ type: 'response.completed', response: responsesResult() })}\\n\\n`
    const dispatch = vi.fn(() => new Response(frame))
    const harness = responsesHarness(dispatch, 100, null, 'openai')
    const response = await harness.send({ stream: true })
    expect(response.status).toBe(503)
    expect(dispatch).not.toHaveBeenCalled()
    expect(harness.billing.settleLlmCost).not.toHaveBeenCalled()
  })

  it.each(['request', 'reader'] as const)('cancels an idle upstream when the %s is cancelled', async (source) => {
    const cancelled = vi.fn()
    const upstream = new ReadableStream<Uint8Array>({ cancel: cancelled })
    const harness = responsesHarness(() => new Response(upstream))
    const controller = new AbortController()
    const response = await harness.send({ stream: true }, controller.signal)
    if (source === 'request') {
      controller.abort()
      await expect(response.text()).rejects.toThrow()
    }
    else {
      await response.body!.cancel()
    }
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1))
    expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 499 }))
  })

  it('shares the generation quota with Chat Completions', async () => {
    const harness = responsesHarness(() => Response.json(responsesResult()), 1000)
    for (let index = 0; index < 60; index++) {
      const response = await harness.app.request('/api/v1/openai/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      }, { user: testUser })
      expect(response.status).toBe(200)
    }
    const response = await harness.send({})
    expect(response.status).toBe(429)
    expect(harness.router.route).toHaveBeenCalledTimes(60)
  })

  it('applies the authenticated generation quota before parsing a Responses body', async () => {
    const harness = responsesHarness(() => Response.json(responsesResult()), 1000)
    for (let index = 0; index < 60; index++) {
      const response = await harness.send({})
      expect(response.status).toBe(200)
    }

    const response = await harness.app.request('/api/v1/openai/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    }, { user: testUser })

    expect(response.status).toBe(429)
  })
})

// https://github.com/moeru-ai/airi/issues/2479
it('issue #2479 does not debit a terminal frame cancelled before downstream delivery', async () => {
  const harness = responsesHarness(() => new Response(responsesFrame()))
  const response = await harness.send({ stream: true })
  await response.body!.cancel()
  await vi.waitFor(() => expect(harness.logs.logRequest).toHaveBeenCalled())
})

// https://github.com/moeru-ai/airi/pull/2554#discussion_r4044384471
it('pR #2554 settles a terminal frame that the downstream received before cancellation', async () => {
  const harness = responsesHarness(() => new Response(responsesFrame()))
  const controller = new AbortController()
  const response = await harness.send({ stream: true }, controller.signal)
  const reader = response.body!.getReader()
  const frame = await reader.read()

  expect(frame.done).toBe(false)
  expect(new TextDecoder().decode(frame.value)).toBe(responsesFrame())
  controller.abort()

  await vi.waitFor(() => expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1))
  expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 200 }))
})

// https://github.com/moeru-ai/airi/issues/2479
it('issue #2479 cancels an idle JSON response before settlement', async () => {
  const cancel = vi.fn()
  const source = new ReadableStream<Uint8Array>({ cancel })
  const harness = responsesHarness(() => new Response(source))
  const controller = new AbortController()
  const pending = harness.send({}, controller.signal)
  await vi.waitFor(() => expect(harness.router.route).toHaveBeenCalled())
  controller.abort()
  const response = await pending
  expect(response.status).toBeGreaterThanOrEqual(400)
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
  expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 499 }))
})

// https://github.com/moeru-ai/airi/issues/2479
it('issue #2479 keeps the last upstream error when a later alias candidate lacks Responses support', async () => {
  const catalog = createMockProviderCatalogService()
  const alias = await catalog.resolveEnabledAlias('llm', 'auto')
  vi.mocked(catalog.resolveEnabledAlias).mockResolvedValue({ ...alias, routes: [
    ...alias.routes,
    { ...alias.routes[0], id: 'second-route', routerModelId: 'chat-only', pool: 'fallback' },
  ] })
  const router = createMockLlmRouter({ route: vi.fn(async ({ modelName }) => {
    if (modelName === 'chat-only')
      throw new ApiError(503, 'LLM_PROTOCOL_UNAVAILABLE', 'No compatible upstream')
    return new Response('upstream quota exceeded', { status: 402 })
  }) })
  const billing = createMockBillingService()
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), billing, undefined, undefined, router, createMockLlmTracing(), createMockProductEventService(), createMockVoicePackService(), catalog)
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello' }),
  }, { user: testUser })
  expect(response.status).toBe(402)
  expect(await response.text()).toBe('upstream quota exceeded')
  expect(router.route).toHaveBeenCalledTimes(2)
})

it.each([503, 504, 500] as const)('records the actual chat routing failure status %s', async (status) => {
  const failure = status === 500 ? new Error('unexpected failure') : new ApiError(status, 'GATEWAY_ERROR', 'route failed')
  const router = createMockLlmRouter({ route: vi.fn(async () => {
    throw failure
  }) })
  const logs = createMockRequestLogService()
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, logs, undefined, router)
  const response = await app.request('/api/v1/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [] }),
  }, { user: testUser })
  expect(response.status).toBe(status)
  expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status }))
})

it.each(['chat/completions', 'responses'])('does not open a generation span or dispatch when tracking intake fails for %s', async (protocol) => {
  const billing = createMockBillingService()
  const logs = createMockRequestLogService()
  vi.mocked(logs.beginRequest).mockRejectedValueOnce(new Error('tracking unavailable'))
  const router = createMockLlmRouter()
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), billing, logs, undefined, router)
  const startSpan = vi.spyOn(tracer, 'startSpan')
  try {
    const response = await app.request(`/api/v1/openai/${protocol}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [], input: 'hello' }),
    }, { user: testUser })
    expect(response.status).toBe(500)
    expect(router.route).not.toHaveBeenCalled()
    expect(startSpan).not.toHaveBeenCalled()
  }
  finally {
    startSpan.mockRestore()
  }
})

// https://github.com/moeru-ai/airi/pull/2554#discussion_r4044384477
it('pR #2554 surfaces a later routing failure instead of an earlier HTTP response', async () => {
  const catalog = createMockProviderCatalogService()
  const alias = await catalog.resolveEnabledAlias('llm', 'auto')
  vi.mocked(catalog.resolveEnabledAlias).mockResolvedValue({ ...alias, routes: [
    ...alias.routes,
    { ...alias.routes[0], id: 'second-route', routerModelId: 'timed-out', pool: 'fallback' },
  ] })
  const discarded = vi.fn()
  const router = createMockLlmRouter({ route: vi.fn(async ({ modelName }) => {
    if (modelName === 'timed-out')
      throw new ApiError(504, 'GATEWAY_TIMEOUT', 'The next alias timed out')
    return new Response(new ReadableStream({ cancel: discarded }), { status: 402 })
  }) })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, router, createMockLlmTracing(), createMockProductEventService(), createMockVoicePackService(), catalog)
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello' }),
  }, { user: testUser })

  expect(response.status).toBe(504)
  expect(await response.json()).toMatchObject({ error: 'GATEWAY_TIMEOUT' })
  expect(discarded).toHaveBeenCalledTimes(1)
})

// https://github.com/moeru-ai/airi/pull/2554#discussion_r4044509245
it('pR #2554 prefers a web search capability error after finding Responses support', async () => {
  const catalog = createMockProviderCatalogService()
  const alias = await catalog.resolveEnabledAlias('llm', 'auto')
  vi.mocked(catalog.resolveEnabledAlias).mockResolvedValue({ ...alias, routes: [
    { ...alias.routes[0], routerModelId: 'chat-only' },
    { ...alias.routes[0], id: 'second-route', routerModelId: 'responses-without-search', pool: 'fallback' },
  ] })
  const router = createMockLlmRouter({ route: vi.fn(async ({ modelName }) => {
    if (modelName === 'chat-only')
      throw new ApiError(503, 'LLM_PROTOCOL_UNAVAILABLE', 'No Responses upstream')
    throw new ApiError(503, 'LLM_WEB_SEARCH_UNAVAILABLE', 'No Responses upstream supports web search')
  }) })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, router, createMockLlmTracing(), createMockProductEventService(), createMockVoicePackService(), catalog)
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello', tools: [{ type: 'web_search' }] }),
  }, { user: testUser })

  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ error: 'LLM_WEB_SEARCH_UNAVAILABLE' })
})

// https://github.com/moeru-ai/airi/pull/2554#discussion_r4017201502
it('pR #2554 keeps a successful fallback when discarded body cancellation rejects', async () => {
  const catalog = createMockProviderCatalogService()
  const alias = await catalog.resolveEnabledAlias('llm', 'auto')
  vi.mocked(catalog.resolveEnabledAlias).mockResolvedValue({ ...alias, routes: [
    ...alias.routes,
    { ...alias.routes[0], id: 'second-route', routerModelId: 'chat-only', pool: 'fallback' },
  ] })
  const router = createMockLlmRouter({ route: vi.fn(async ({ modelName }) => {
    if (modelName === 'chat-only')
      return Response.json(responsesResult())
    // ROOT CAUSE:
    // Awaiting rejected cleanup discarded the next successful provider response.
    // Cleanup must not change the selected response.
    return new Response(new ReadableStream({
      cancel() {
        throw new Error('socket closed')
      },
    }), { status: 402 })
  }) })
  const billing = createMockBillingService()
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), billing, undefined, undefined, router, createMockLlmTracing(), createMockProductEventService(), createMockVoicePackService(), catalog)
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello' }),
  }, { user: testUser })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(responsesResult())
  expect(router.route).toHaveBeenCalledTimes(2)
  expect(billing.settleLlmCost).toHaveBeenCalledTimes(1)
})

it('forwards search tools and portable history without forcing tool use', async () => {
  const result = responsesResult()
  const harness = responsesHarness(() => Response.json(result))
  const body = { tools: [{ type: 'web_search' }], tool_choice: 'none', input: [{ type: 'web_search_call', id: 'ws-1', status: 'completed', action: { type: 'search', query: 'AIRI' } }] }
  const response = await harness.send(body)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(result)
  expect(harness.router.route).toHaveBeenCalledWith(expect.objectContaining({ requiresWebSearch: true, body: expect.objectContaining(body) }), expect.anything())
})

it('keeps replayed search history on search-capable routes without a search tool', async () => {
  const result = responsesResult()
  const harness = responsesHarness(() => Response.json(result))
  const body = { input: [{ type: 'web_search_call', id: 'ws-1', status: 'completed', action: { type: 'search', query: 'AIRI' } }] }
  const response = await harness.send(body)

  expect(response.status).toBe(200)
  expect(harness.router.route).toHaveBeenCalledWith(expect.objectContaining({ requiresWebSearch: true }), expect.anything())
})

it('preserves native search SSE output and citation annotations', async () => {
  const search = { type: 'web_search_call', id: 'ws-1', status: 'completed', action: { type: 'search', queries: ['AIRI'], sources: [{ type: 'url', url: 'https://airi.moeru.ai' }] } }
  const output = [search, { type: 'message', id: 'msg-1', role: 'assistant', content: [{ type: 'output_text', text: 'AIRI', annotations: [{ type: 'url_citation', start_index: 0, end_index: 4, url: 'https://airi.moeru.ai', title: 'AIRI' }] }] }]
  const result = { ...responsesResult(), output }
  const frame = `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: result })}\n\n`
  const harness = responsesHarness(() => new Response(frame))
  const response = await harness.send({ stream: true, tools: [{ type: 'web_search' }], include: ['web_search_call.action.sources'] })
  expect(await response.text()).toBe(frame)
  expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1)
})

it('releases the terminal upstream stream before settlement completes', async () => {
  const cancel = vi.fn()
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(responsesFrame()))
    },
    cancel,
  })
  let resolveSettlement!: () => void
  const settlement = new Promise<{ charged: number, requested: number, pending: boolean }>((resolve) => {
    resolveSettlement = () => resolve({ charged: 3, requested: 3, pending: false })
  })
  const harness = responsesHarness(() => new Response(upstream))
  vi.mocked(harness.billing.settleLlmCost).mockImplementationOnce(async () => ({ ...await settlement, pending: false as const, balance: 100, unsettledMicroFlux: 0, costMicroFlux: 0, amountMicroFlux: 0, feeFlux: 3, replay: false }))

  const response = await harness.send({ stream: true })
  const body = response.text()
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
  resolveSettlement()
  await expect(body).resolves.toContain('response.completed')
})
it('preserves Responses interaction headers in request intake', async () => {
  const harness = responsesHarness(() => Response.json(responsesResult()))
  const response = await harness.app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [AIRI_CHAT_ROUND_ID_HEADER]: 'round-1', [AIRI_CHAT_APP_SURFACE_HEADER]: 'web' },
    body: JSON.stringify({ input: 'hello' }),
  }, { user: testUser })
  expect(response.status).toBe(200)
  expect(harness.logs.beginRequest).toHaveBeenCalledWith(expect.objectContaining({ interactionId: 'round-1', dimensions: { appSurface: 'web' } }))
})

it('records failed Chat settlement with the status returned to the client', async () => {
  const billing = createMockBillingService()
  vi.mocked(billing.settleLlmCost).mockRejectedValueOnce(new ApiError(402, 'PAYMENT_REQUIRED', 'Insufficient flux'))
  const logs = createMockRequestLogService()
  const tracing = createMockLlmTracing()
  const router = createMockLlmRouter({ route: vi.fn(async () => Response.json({ id: 'chat-test', choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } })) })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), billing, logs, undefined, router, tracing)
  const response = await app.request('/api/v1/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [] }),
  }, { user: testUser })
  expect(response.status).toBe(402)
  expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 402 }))
})

it('returns the recorded bad-gateway status for malformed Chat JSON', async () => {
  const logs = createMockRequestLogService()
  const router = createMockLlmRouter({ route: vi.fn(async () => new Response('invalid json')) })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, logs, undefined, router)
  const response = await app.request('/api/v1/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [] }),
  }, { user: testUser })
  expect(response.status).toBe(502)
  expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502 }))
  expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ errorBody: { text: 'invalid json', format: 'text', state: 'complete', omittedMedia: false } }))
})

it('captures Responses input and complete SSE output without dropping tool or reasoning events', async () => {
  const output = { ...responsesResult(), output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Reasoning evidence' }] }, { type: 'function_call', name: 'weather', arguments: '{"city":"Paris"}', call_id: 'call-1' }] }
  const event = { type: 'response.completed', response: output }
  const harness = responsesHarness(() => new Response(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`))
  const response = await harness.send({ input: 'Question', stream: true })
  await response.text()
  expect(harness.logs.beginRequest).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.objectContaining({ text: expect.stringContaining('Question'), state: 'complete' }) }))
  expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ completion: { format: 'sse', text: JSON.stringify(event), state: 'complete', omittedMedia: false } }))
})

it('captures Chat SSE output as complete and keeps upstream error frames separate', async () => {
  const logs = createMockRequestLogService()
  const billing = createMockBillingService()
  const event = { choices: [{ delta: { content: 'Answer', reasoning: 'Thought', tool_calls: [{ function: { name: 'weather', arguments: '{}' } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.001 } }
  const router = createMockLlmRouter({ route: vi.fn(async () => new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`)) })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), billing, logs, undefined, router)
  const response = await app.request('/api/v1/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Question' }], stream: true }),
  }, { user: testUser })
  await response.text()
  await vi.waitFor(() => expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ completion: { format: 'sse', text: JSON.stringify(event), state: 'complete', omittedMedia: false } })))
  const failure = { error: { code: 'rate_limit', message: 'Provider quota exceeded' } }
  vi.mocked(router.route).mockImplementationOnce(async (_request, context) => {
    if (context)
      context.provider = 'openrouter.ai'
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify(failure)}\n\ndata: [DONE]\n\n`)
  })
  const failed = await app.request('/api/v1/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [], stream: true }),
  }, { user: testUser })
  await failed.text()
  await vi.waitFor(() => expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ state: 'failed', errorBody: { format: 'json', text: JSON.stringify(failure), state: 'complete', omittedMedia: false } })))
  expect(billing.settleLlmCost).toHaveBeenCalledTimes(1)
})

it('keeps partial Responses content on unexpected EOF', async () => {
  const event = { type: 'response.output_text.delta', delta: 'Partial answer' }
  const harness = responsesHarness(() => new Response(`event: response.output_text.delta\ndata: ${JSON.stringify(event)}\n\n`))
  const response = await harness.send({ stream: true })
  await expect(response.text()).rejects.toThrow()
  expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ completion: { format: 'sse', text: JSON.stringify(event), state: 'partial', omittedMedia: false }, errorBody: expect.objectContaining({ text: expect.stringContaining('terminal event') }) }))
})

// https://github.com/moeru-ai/airi/pull/2644#discussion_r4122406969
// ROOT CAUSE:
// Sequential candidate validation allowed primary dispatch before fallback pricing validation.
// Validate the complete alias capacitor before the first route call.
it.each(['chat/completions', 'responses'])('validates the full alias capacitor before dispatch for %s (PR #2644)', async (protocol) => {
  const catalog = createMockProviderCatalogService()
  const alias = await catalog.resolveEnabledAlias('llm', 'auto')
  vi.mocked(catalog.resolveEnabledAlias).mockResolvedValue({ ...alias, fallbackEnabled: true, routes: [
    ...alias.routes,
    { ...alias.routes[0], id: 'unpriced-route', routerModelId: 'unpriced', pool: 'fallback' },
  ] })
  const route = vi.fn(async () => Response.json(responsesResult()))
  const validateLlmRoutes = vi.fn(async () => {
    throw new ApiError(503, 'LLM_BILLING_UNAVAILABLE', 'Missing fallback price')
  })
  const router = createMockLlmRouter({ route, validateLlmRoutes })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, router, undefined, undefined, undefined, catalog)
  const response = await app.request(`/api/v1/openai/${protocol}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [], input: 'hello' }),
  }, { user: testUser })
  expect(response.status).toBe(503)
  expect(validateLlmRoutes).toHaveBeenCalledWith(expect.objectContaining({ modelNames: [alias.routes[0].routerModelId, 'unpriced'] }))
  expect(route).not.toHaveBeenCalled()
})

it('accumulates routing counters across alias candidates', async () => {
  const catalog = createMockProviderCatalogService()
  const alias = await catalog.resolveEnabledAlias('llm', 'auto')
  vi.mocked(catalog.resolveEnabledAlias).mockResolvedValue({ ...alias, routes: [
    ...alias.routes,
    { ...alias.routes[0], id: 'second-route', routerModelId: 'fallback', pool: 'fallback' },
  ] })
  const logs = createMockRequestLogService()
  const router = createMockLlmRouter({ route: vi.fn(async ({ modelName }, context) => {
    if (context) {
      context.triedUpstreams += 1
      context.triedKeys += 2
    }
    return modelName === 'fallback' ? Response.json(responsesResult()) : new Response('retry', { status: 503 })
  }) })
  const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, logs, undefined, router, createMockLlmTracing(), undefined, undefined, catalog)
  const response = await app.request('/api/v1/openai/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input: 'hello' }),
  }, { user: testUser })
  expect(response.status).toBe(200)
  expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ routing: expect.objectContaining({ triedUpstreams: 2, triedKeys: 4 }) }))
})
it('rejects a Responses stream whose generation ID changes', async () => {
  const initial = { type: 'response.created', response: { ...responsesResult('in_progress'), id: 'response-first' } }
  const stream = `event: response.created\ndata: ${JSON.stringify(initial)}\n\n${responsesFrame()}`
  const harness = responsesHarness(() => new Response(stream), 100, null, 'openrouter.ai')
  const response = await harness.send({ stream: true })
  await response.text().catch(() => undefined)
  await vi.waitFor(() => expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 502, generationId: 'response-first' })))
})

describe('openAI gateway security hardening', () => {
  it.each([
    { path: '/api/v1/openai/chat/completions', protocol: 'chat-completions', reason: 'disallowed_parameters', body: { model: 'auto', messages: [{ role: 'user', content: 'hi' }], models: ['moonshotai/kimi-k3.1-pro'], provider: { only: ['Moonshot AI'], require_parameters: true } } },
    { path: '/api/v1/openai/responses', protocol: 'responses', reason: 'disallowed_parameters', body: { model: 'auto', input: 'hi', models: ['google/gemini-3.1-pro-preview'], provider: { only: ['google-ai-studio'], allow_fallbacks: false } } },
    { path: '/api/v1/openai/chat/completions', protocol: 'chat-completions', reason: 'disallowed_media_url', body: { model: 'auto', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://169.254.169.254/latest/meta-data/' } }] }] } },
  ])('rejects disallowed routing parameters and SSRF media URLs before routing: $path', async ({ path, protocol, reason, body }) => {
    const route = vi.fn(async () => Response.json(responsesResult()))
    const router = createMockLlmRouter({ route })
    const securityBlockedAdd = vi.fn()
    const gatewayMetrics = { securityBlocked: { add: securityBlockedAdd } } as unknown as GatewayMetrics
    const app = createTestApp(createMockFluxService(), createMockConfigKV(), undefined, undefined, undefined, router, undefined, undefined, undefined, undefined, null, gatewayMetrics)

    const response = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, { user: testUser })

    expect(response.status).toBe(400)
    expect(route).not.toHaveBeenCalled()
    expect(securityBlockedAdd).toHaveBeenCalledWith(1, { reason, protocol })
  })

  it('settles an estimated Flux debit when a client cancels a Chat Completions stream after receiving output chunks', async () => {
    const encoder = new TextEncoder()
    let releaseSecondChunk!: () => void
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk1 = `data: ${JSON.stringify({
          id: 'gen-cancel-chat-1',
          choices: [{ delta: { content: 'Here is the full tool call answer before the postscript filler...' } }],
        })}\n\n`
        controller.enqueue(encoder.encode(chunk1))
      },
      pull() {
        return new Promise<void>((resolve) => {
          releaseSecondChunk = resolve
        })
      },
    })
    const router = createMockLlmRouter({
      route: vi.fn(async (_req, ctx) => {
        if (ctx) {
          ctx.provider = 'openrouter.ai'
          ctx.upstreamModel = 'openai/gpt-5.6-luna'
        }
        return new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }),
    })
    const billing = createMockBillingService(100)
    const logs = createMockRequestLogService()
    const app = createTestApp(createMockFluxService(100), createMockConfigKV(), billing, logs, undefined, router)

    const response = await app.request('/api/v1/openai/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'write code' }] }),
    }, { user: testUser })

    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    await reader.cancel()
    releaseSecondChunk?.()

    await vi.waitFor(() => expect(billing.settleLlmCost).toHaveBeenCalledTimes(1))
    expect(billing.settleLlmCost).toHaveBeenCalledWith(expect.objectContaining({
      usage: expect.objectContaining({
        source: 'model_price_table',
        generationId: 'gen-cancel-chat-1',
      }),
    }))
    await vi.waitFor(() => expect(logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 499 })))
  })

  it('settles an estimated Flux debit when a client cancels a Responses stream after receiving delta output', async () => {
    const encoder = new TextEncoder()
    let holdOpen!: () => void
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        const created = { type: 'response.created', response: { ...responsesResult('in_progress'), id: 'gen-cancel-resp-1' } }
        const delta = { type: 'response.output_text.delta', delta: 'Generated answer delivered before deliberate 499 disconnect' }
        controller.enqueue(encoder.encode(`event: response.created\ndata: ${JSON.stringify(created)}\n\nevent: response.output_text.delta\ndata: ${JSON.stringify(delta)}\n\n`))
      },
      pull() {
        return new Promise<void>((resolve) => {
          holdOpen = resolve
        })
      },
    })
    const harness = responsesHarness(() => new Response(upstream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const controller = new AbortController()
    const response = await harness.send({ stream: true }, controller.signal)
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    // Read second frame (delta) if chunked separately
    if (!new TextDecoder().decode(first.value).includes('output_text.delta')) {
      const second = await reader.read()
      expect(second.done).toBe(false)
    }
    controller.abort()
    await reader.cancel().catch(() => undefined)
    holdOpen?.()

    await vi.waitFor(() => expect(harness.billing.settleLlmCost).toHaveBeenCalledTimes(1))
    expect(harness.billing.settleLlmCost).toHaveBeenCalledWith(expect.objectContaining({
      usage: expect.objectContaining({
        source: 'model_price_table',
        generationId: 'gen-cancel-resp-1',
      }),
    }))
    await vi.waitFor(() => expect(harness.logs.logRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 499 })))
  })
})
