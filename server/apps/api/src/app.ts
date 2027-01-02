import type { InternalRequestSigner } from '@proj-airi/backend-shared/internal-auth'
import type { AccountEventPublisher } from '@proj-airi/backend-shared/redis-stream'

import type { Database } from './libs/db'
import type { Env } from './libs/env'
import type { OtelInstance } from './otel'
import type { Verifier as AppleIapVerifier } from './routes/apple-iap/verifier'
import type { StreamingTtsVoiceType } from './routes/audio-speech-ws/session'
import type { AuthInternalClient } from './services/adapters/auth-internal'
import type { ConfigKVService } from './services/adapters/config-kv'
import type { RevenuecatSubscriberClient } from './services/adapters/revenuecat-subscriber'
import type { RevenuecatSubscriptionSync } from './services/adapters/revenuecat-subscriptions'
import type { AccountFileService } from './services/domain/account-files'
import type { AttachmentService } from './services/domain/attachments'
import type { BillingService } from './services/domain/billing/billing-service'
import type { LlmBillingService } from './services/domain/billing/llm-billing'
import type { CharacterService } from './services/domain/characters'
import type { ChatService } from './services/domain/chats'
import type { DisplayModelService } from './services/domain/display-models'
import type { DocumentStores } from './services/domain/document-stores'
import type { FluxService } from './services/domain/flux'
import type { FluxTransactionService } from './services/domain/flux-transaction'
import type { LlmRouterService } from './services/domain/llm-router'
import type { PaymentService } from './services/domain/payment'
import type { ProductEventService } from './services/domain/product-events'
import type { ProviderCatalogService } from './services/domain/provider-catalog'
import type { ProviderService } from './services/domain/providers'
import type { RequestLogService } from './services/domain/request-log'
import type { SyncFeedService } from './services/domain/sync-feed'
import type { UserDeletionService } from './services/domain/user-deletion'
import type { VoicePackService } from './services/domain/voice-packs'
import type { HonoEnv } from './types/hono'
import type { EnvelopeCrypto } from './utils/envelope-crypto'

import process from 'node:process'

import Redis from 'ioredis'
import Stripe from 'stripe'

import { initLogger, LoggerFormat, LoggerLevel, setGlobalHookPostLog, useLogger } from '@guiiai/logg'
import { createNodeWebSocket } from '@hono/node-ws'
import { httpInstrumentationMiddleware } from '@hono/otel'
import { createErrorHandler, createPayloadTooLargeError, ok } from '@proj-airi/backend-shared/http'
import { createInternalRequestSigner, INTERNAL_SERVICES } from '@proj-airi/backend-shared/internal-auth'
import { accountEventsStream, createStreamPublisher } from '@proj-airi/backend-shared/redis-stream'
import { INFERENCE_MAX_REQUEST_BYTES } from '@proj-airi/server-sdk-shared'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { logger as honoLogger } from 'hono/logger'
import { parseAccept } from 'hono/utils/accept'
import { createLoggLogger, injeca } from 'injeca'

import { createApiStreamConsumers } from './consumers'
import { createDrizzle, migrateDatabase } from './libs/db'
import { parsedEnv } from './libs/env'
import { initializeExternalDependency } from './libs/external-dependency'
import { resolveRequestAuth } from './libs/request-auth'
import { createRetryableWsEvents, createUnauthorizedWsEvents } from './libs/ws-auth'
import { authGuard, sessionMiddleware } from './middlewares/auth'
import { emitOtelLog, initOtel } from './otel'
import { registerDbPoolGauge } from './otel/gauges/db-pool'
import { registerTtsPoolGauge } from './otel/gauges/tts-pool'
import { registerWsOnlineUsersGauge } from './otel/gauges/ws-online-users'
import { createAccountRoutes } from './routes/account'
import { createAccountFileRoutes } from './routes/account-files'
import { createAppleIapRoutes } from './routes/apple-iap'
import { createVerifier as createAppleIapVerifier } from './routes/apple-iap/verifier'
import { createAttachmentRoutes } from './routes/attachments'
import { createAudioSpeechWsHandlers } from './routes/audio-speech-ws'
import { createAudioTranscriptionStreamHandler } from './routes/audio-transcription-stream/route'
import { createCharacterRoutes } from './routes/characters'
import { createChatWsRuntime } from './routes/chat-ws/runtime'
import { publishChatSyncOutcome, publishSyncNotice, publishSyncPush } from './routes/chat-ws/sync-push'
import { createChatWsV1Handlers } from './routes/chat-ws/v1'
import { createChatWsV2Handlers } from './routes/chat-ws/v2'
import { createChatWsPayloadLimit } from './routes/chat-ws/v2/payload-limit'
import { createChatRoutes } from './routes/chats'
import { createDisplayModelRoutes } from './routes/display-models'
import { createFieldSyncRoutes } from './routes/field-sync'
import { createFluxRoutes } from './routes/flux'
import { createLlmRequestRoutes } from './routes/llm-requests'
import { createV1Routes } from './routes/openai/v1'
import { AIRI_CHAT_APP_SURFACE_HEADER } from './routes/openai/v1/analytics'
import { createPaymentRoutes } from './routes/payments'
import { createProviderRoutes } from './routes/providers'
import { createRevenuecatRoutes } from './routes/revenuecat'
import { createStripeRoutes } from './routes/stripe'
import { createSyncRoutes } from './routes/sync'
import { createVoicePackRoutes } from './routes/voice-packs'
import { createAuthInternalClient } from './services/adapters/auth-internal'
import { createConfigKVService } from './services/adapters/config-kv'
import { createConfigKVStore } from './services/adapters/config-kv/store'
import { createS3ObjectStore } from './services/adapters/object-store'
import { createPosthogSink } from './services/adapters/posthog'
import { createRevenuecatSubscriberClient } from './services/adapters/revenuecat-subscriber'
import { createRevenuecatSubscriptionSync } from './services/adapters/revenuecat-subscriptions'
import { createVoiceMarketHome } from './services/domain/account-documents'
import { createAccountFileService } from './services/domain/account-files'
import { createAttachmentService } from './services/domain/attachments'
import { createBillingService } from './services/domain/billing/billing-service'
import { createLlmBillingService } from './services/domain/billing/llm-billing'
import { SpeechBilling } from './services/domain/billing/speech-billing'
import { createCharacterCardMarketHome } from './services/domain/character-cards'
import { createCharacterService } from './services/domain/characters'
import { createChatService } from './services/domain/chats'
import { createDisplayModelService } from './services/domain/display-models'
import { createDocumentStores, documentKinds } from './services/domain/document-stores'
import { createFluxService } from './services/domain/flux'
import { createFluxTransactionService } from './services/domain/flux-transaction'
import { createConcurrencyLedger, createConfigSyncSubscriber, createLlmRouterService } from './services/domain/llm-router'
import { createMarketItemService } from './services/domain/market-items'
import { createPaymentService } from './services/domain/payment'
import { createPaymentReceiptService } from './services/domain/payment/receipt'
import { createProductEventService } from './services/domain/product-events'
import { createProviderCatalogService } from './services/domain/provider-catalog'
import { createProviderService } from './services/domain/providers'
import { createRequestLogService } from './services/domain/request-log'
import { createSyncFeedService, documentFeedSources } from './services/domain/sync-feed'
import { recordSyncRequests, syncEndpoints } from './services/domain/sync-observability'
import { createUploadSessionService } from './services/domain/upload-sessions'
import { createUserDeletionService } from './services/domain/user-deletion'
import { createVoicePackService } from './services/domain/voice-packs'
import { VoiceUsageMeter } from './services/domain/voice-usage'
import { createEnvelopeCrypto } from './utils/envelope-crypto'
import { nanoid } from './utils/id'
import { getTrustedOrigin } from './utils/origin'

interface AppDeps {
  db: Database
  attachmentService: AttachmentService
  documentStores: DocumentStores
  characterService: CharacterService
  chatService: ChatService
  syncFeedService: SyncFeedService
  providerService: ProviderService
  fluxService: FluxService
  fluxTransactionService: FluxTransactionService
  paymentService: PaymentService
  appleIapVerifier: AppleIapVerifier | null
  stripe: Stripe | null
  llmBilling: LlmBillingService
  billingService: BillingService
  speechBilling: SpeechBilling
  subscriptionSync: RevenuecatSubscriptionSync
  accountEvents: AccountEventPublisher
  internalRequestSigner: InternalRequestSigner
  authInternalClient: AuthInternalClient
  revenuecatSubscriber: RevenuecatSubscriberClient
  requestLogService: RequestLogService
  voicePackService: VoicePackService
  displayModelService: DisplayModelService
  accountFileService: AccountFileService
  productEventService: ProductEventService
  configKV: ConfigKVService
  envelopeCrypto: EnvelopeCrypto
  redis: Redis
  env: Env
  otel: OtelInstance | null
  userDeletionService: UserDeletionService
  llmRouter: LlmRouterService
  providerCatalogService: ProviderCatalogService
}

const MAX_UNAUTHENTICATED_CHAT_WS_FRAME_BYTES = 8192
const DEFAULT_API_MAX_REQUEST_BYTES = 1024 * 1024
/** Inference routes carry inline images and files, so they accept the larger body of the shared contract. */
const INFERENCE_PATHS: ReadonlySet<string> = new Set(['/api/v1/openai/chat/completions', '/api/v1/openai/responses'])

function apiBodyLimit(maxSize: number) {
  return bodyLimit({
    maxSize,
    onError: () => {
      throw createPayloadTooLargeError('Payload Too Large')
    },
  })
}

export async function buildApp(deps: AppDeps) {
  const logger = useLogger('app').useGlobalConfig()
  const webAppUrl = deps.env.WEB_APP_URL
  const docsUrl = new URL('/docs', webAppUrl).toString()
  const paymentReceipts = createPaymentReceiptService(deps.db, deps.stripe)

  const app = new Hono<HonoEnv>()
    .use('*', async (c, next) => {
      await next()

      // NOTICE: Stale API payloads are unsafe to serve from edge caches after
      // user, billing, or configuration mutations.
      c.res.headers.set('Cache-Control', 'no-store, no-cache, private, max-age=0')
      c.res.headers.set('Pragma', 'no-cache')
      c.res.headers.set('Expires', '0')
    })
    .use(
      '/api/*',
      cors({
        origin: origin => getTrustedOrigin(origin, deps.env.ADDITIONAL_TRUSTED_ORIGINS),
        credentials: true,
      }),
    )
    .use(honoLogger())

  if (deps.otel) {
    // @hono/otel records `http.server.request.duration` and
    // `http.server.active_requests` with the matched Hono route pattern
    // (auto-instrumentation can't see Hono's router, so it would emit empty
    // `http.route` and concrete URLs, the previous Latency-by-Route bug).
    //
    // K8s-style probes are high-frequency and zero-signal for product
    // metrics; skip outright so they don't pollute http.* dashboards.
    const otelMw = httpInstrumentationMiddleware({
      serviceName: deps.env.OTEL_SERVICE_NAME,
      serviceVersion: process.env.npm_package_version || '0.0.0',
    })
    app.use('*', async (c, next) => {
      if (c.req.path === '/livez' || c.req.path === '/readyz')
        return next()
      return otelMw(c, next)
    })

    // Each route of the account sync once, with its kind and direction. See `services/domain/sync-observability.ts`.
    const syncMetrics = deps.otel.sync
    for (const endpoint of syncEndpoints(documentKinds(deps.documentStores)))
      app.on(endpoint.method, endpoint.path, recordSyncRequests(syncMetrics, endpoint, AIRI_CHAT_APP_SURFACE_HEADER))
  }

  // WebSocket setup — must be registered BEFORE bodyLimit middleware
  const { injectWebSocket, upgradeWebSocket, wss } = createNodeWebSocket({ app })
  const chatWsPayloadLimit = createChatWsPayloadLimit(MAX_UNAUTHENTICATED_CHAT_WS_FRAME_BYTES)
  wss.on('connection', (socket, request) => {
    if (new URL(request.url ?? '/', 'http://localhost').pathname !== '/ws/v2/chat')
      return

    // NOTICE:
    // @hono/node-ws creates one ws server with a 100 MiB default frame limit.
    // The library has no per-route maxPayload option, so use ws's receiver limit.
    // Source: @hono/node-ws@1.3.0 dist/index.js; ws@8.20.0 Receiver._maxPayload.
    // Removal condition: @hono/node-ws supports maxPayload per upgrade route.
    chatWsPayloadLimit.restrict(socket)
  })
  // Per-process stable id used by the chat-ws sub callback to skip echoes of
  // its own publishes. Falls back to a random nanoid when ops do not provide
  // SERVER_INSTANCE_ID, which is fine because we only need uniqueness across
  // simultaneously-running api instances, not across restarts.
  const instanceId = process.env.SERVER_INSTANCE_ID || nanoid()
  const chatWsRuntime = createChatWsRuntime(deps.redis, instanceId, deps.otel?.engagement ?? null)
  // Each committed chat write, over REST or over the socket, reaches the devices of its users through this runtime.
  deps.chatService.onSyncOutcome(outcome => publishChatSyncOutcome(chatWsRuntime, outcome))
  // A write of a synced document reaches the devices of the account the same way.
  // A document with a secret field sends only the cursors, so a key never travels over the socket. Each device reads the feed.
  for (const { store } of documentKinds(deps.documentStores)) {
    store.onSyncPush(({ userId, event }) => event.changes
      ? publishSyncPush(chatWsRuntime, userId, { ...event, changes: event.changes })
      : publishSyncNotice(chatWsRuntime, userId, event))
  }
  deps.accountFileService.onSyncPush(push => publishSyncPush(chatWsRuntime, push.userId, push.event))
  deps.displayModelService.onSyncPush(push => publishSyncPush(chatWsRuntime, push.userId, push.event))
  const chatWsV2Setup = createChatWsV2Handlers(
    deps.chatService,
    deps.redis,
    instanceId,
    async (token) => {
      const session = await resolveRequestAuth(
        deps.db,
        deps.env,
        new Headers({ Authorization: `Bearer ${token}` }),
      )
      return session?.user?.id ?? null
    },
    deps.otel?.engagement ?? null,
    chatWsRuntime,
    chatWsPayloadLimit.restore,
  )
  const chatWsV1Setup = createChatWsV1Handlers(deps.chatService, deps.redis, instanceId, deps.otel?.engagement ?? null, chatWsRuntime)

  async function resolveWsUpgradeAuth(headers: Headers, queryToken: string | undefined) {
    if (queryToken) {
      return await resolveRequestAuth(
        deps.db,
        deps.env,
        new Headers({ Authorization: `Bearer ${queryToken}` }),
      )
    }
    return await resolveRequestAuth(
      deps.db,
      deps.env,
      headers,
      {
        requireTrustedOriginForCookie: true,
        internalRequestSigner: deps.internalRequestSigner,
      },
    )
  }

  // `/ws/chat` keeps query-token authentication for deployed clients and also
  // accepts a trusted-origin Better Auth session cookie on upgrade.
  app.get('/ws/chat', upgradeWebSocket(async (c) => {
    let session
    try {
      session = await resolveWsUpgradeAuth(c.req.raw.headers, c.req.query('token'))
    }
    catch {
      return createRetryableWsEvents()
    }
    if (!session?.user)
      return createUnauthorizedWsEvents()

    return chatWsV1Setup(session.user.id)
  }))

  app.get('/ws/v2/chat', upgradeWebSocket(async (c) => {
    try {
      const session = await resolveRequestAuth(
        deps.db,
        deps.env,
        c.req.raw.headers,
        {
          requireTrustedOriginForCookie: true,
          internalRequestSigner: deps.internalRequestSigner,
        },
      )
      return chatWsV2Setup(session?.user?.id)
    }
    catch {
      return createRetryableWsEvents()
    }
  }))

  // One meter per process: it owns the only callback on the voice session gauge.
  const voiceUsage = new VoiceUsageMeter(deps.configKV, deps.otel?.voice, deps.otel?.genAi.costUsd)

  // Bidirectional streaming TTS proxy. Accepts `?token=` for native clients
  // and a trusted-origin Better Auth session cookie on same-origin BFF upgrades.
  const audioSpeechWsSetup = createAudioSpeechWsHandlers({
    configKV: deps.configKV,
    envelopeCrypto: deps.envelopeCrypto,
    speechBilling: deps.speechBilling,
    genAi: deps.otel?.genAi,
    voiceUsage,
  })
  app.get('/api/v1/audio/speech/ws', upgradeWebSocket(async (c) => {
    let session
    try {
      session = await resolveWsUpgradeAuth(c.req.raw.headers, c.req.query('token'))
    }
    catch {
      return createRetryableWsEvents()
    }
    if (!session?.user)
      return createUnauthorizedWsEvents()

    return audioSpeechWsSetup(session.user.id, {
      trigger: c.req.query('tts_trigger') === 'auto' ? 'auto' : 'manual',
      source: parseTtsSource(c.req.query('tts_source'), 'audio.speech.ws'),
      voiceType: parseTtsVoiceType(c.req.query('tts_voice_type')),
      turnId: c.req.query('turn_id'),
    })
  }))

  // Realtime ASR proxy. Mounted before the global bodyLimit middleware because
  // the request body is a live microphone PCM stream rather than a bounded JSON
  // payload. Auth is resolved manually here for the same reason.
  app.post('/api/v1/audio/transcriptions/stream', createAudioTranscriptionStreamHandler({
    db: deps.db,
    env: deps.env,
    configKV: deps.configKV,
    envelopeCrypto: deps.envelopeCrypto,
    providerCatalogService: deps.providerCatalogService,
    internalRequestSigner: deps.internalRequestSigner,
    genAi: deps.otel?.genAi,
    voiceUsage,
  }))

  // Cross-instance config invalidation. The subscriber owns its own
  // connection + lifecycle metrics; see services/llm-router/config-sync-subscriber.ts.
  createConfigSyncSubscriber({
    redis: deps.redis,
    configKV: deps.configKV,
    llmRouter: deps.llmRouter,
    gatewayMetrics: deps.otel?.gateway ?? null,
    instanceId: deps.env.OTEL_SERVICE_NAME,
    logger: useLogger('config-sync').useGlobalConfig(),
  })

  // Built once so the OpenAI-compat and audio routers share the same closure
  // (helpers like recordMetrics / recordRequestLog cross both surfaces) but
  // mount at different prefixes — see the `.route` calls below.
  const v1Routes = createV1Routes({
    fluxService: deps.fluxService,
    billingService: deps.billingService,
    llmBilling: deps.llmBilling,
    configKV: deps.configKV,
    requestLogService: deps.requestLogService,
    productEventService: deps.productEventService,
    speechBilling: deps.speechBilling,
    llmRouter: deps.llmRouter,
    providerCatalogService: deps.providerCatalogService,
    voicePackService: deps.voicePackService,
    redis: deps.redis,
    genAi: deps.otel?.genAi,
    revenue: deps.otel?.revenue,
    rateLimitMetrics: deps.otel?.rateLimit,
    voiceUsage,
  })
  const documentApp = new Hono<HonoEnv>()
  for (const { path, store, documentName } of documentKinds(deps.documentStores))
    documentApp.route(`/${path}`, createFieldSyncRoutes(store, documentName))

  const defaultApiBodyLimit = apiBodyLimit(DEFAULT_API_MAX_REQUEST_BYTES)
  const inferenceBodyLimit = apiBodyLimit(INFERENCE_MAX_REQUEST_BYTES)

  const builtApp = app
    .use('*', sessionMiddleware(deps.db, deps.env, deps.internalRequestSigner))
    // Authenticate before accepting the larger inference envelope. These routes
    // support inline image, file, and video data that exceed the default API
    // limit, but unauthenticated callers must not get the larger allowance.
    .use('/api/v1/openai/chat/completions', authGuard)
    .use('/api/v1/openai/chat/completions', inferenceBodyLimit)
    .use('/api/v1/openai/responses', authGuard)
    .use('/api/v1/openai/responses', inferenceBodyLimit)
    .use('*', async (c, next) => {
      if (INFERENCE_PATHS.has(c.req.path))
        return next()
      return defaultApiBodyLimit(c, next)
    })
    .onError(createErrorHandler(logger))

    /**
     * Liveness probe (K8s convention). Returns 200 as long as the Node
     * process is alive. Must not touch Postgres, Redis, or any external
     * dependency: a single upstream blip should NOT cause Railway to
     * recycle the pod (R13/R14).
     */
    // eslint-disable-next-line no-restricted-syntax -- The health probe contract owns this body.
    .on('GET', '/livez', c => c.json({ status: 'live' }))
    /**
     * Readiness probe (K8s convention). Verifies the instance can serve
     * traffic by pinging Postgres + Redis (the only two infra dependencies
     * that, if down, mean we genuinely can't serve). Gateway-internal key
     * health is intentionally NOT checked (R14): one bad upstream key
     * must not pull the whole instance out of the load balancer pool.
     */
    .on('GET', '/readyz', async (c) => {
      // Run both checks in parallel and let either fail independently.
      const [dbResult, redisResult] = await Promise.allSettled([
        deps.db.execute('SELECT 1'),
        deps.redis.ping(),
      ])

      const dbReady = dbResult.status === 'fulfilled'
      const redisReady = redisResult.status === 'fulfilled'
      const ready = dbReady && redisReady

      // eslint-disable-next-line no-restricted-syntax -- The health probe contract owns this body and its 503.
      return c.json(
        {
          status: ready ? 'ready' : 'not_ready',
          checks: { db: dbReady ? 'ok' : 'fail', redis: redisReady ? 'ok' : 'fail' },
        },
        ready ? 200 : 503,
      )
    })

    .on('GET', '/', (context) => {
      context.header('Vary', 'Accept')
      const accept = context.req.header('Accept')
      if (accept && parseAccept(accept).some(media => media.type.toLowerCase() === 'text/html' && media.q > 0))
        return context.redirect(webAppUrl, 302)

      return ok(context, {
        service: 'airi-api',
        message: `This is the Project AIRI API server. Visit ${webAppUrl} to use the product, or see the docs at ${docsUrl}.`,
        docs: docsUrl,
        ui: webAppUrl,
      })
    })

    .route('/api/v1/account', createAccountRoutes({
      revenuecatSubscriber: deps.revenuecatSubscriber,
      authInternalClient: deps.authInternalClient,
    }))

    /**
     * Character routes are handled by the character service.
     */
    .route('/api/v1/characters', createCharacterRoutes(deps.characterService))

    /**
     * Field-sync routes synchronize the documents of a user between devices: cards, memories, settings, recipes,
     * and tool cards.
     */
    .route('/api/v1', documentApp)

    /**
     * Display model routes sync imported Live2D and VRM originals through private object storage.
     */
    .route('/api/v1/display-models', createDisplayModelRoutes(deps.displayModelService))

    /**
     * Account file routes upload backgrounds, stage backdrops, stickers, and MMD motions. The change feed lists them.
     */
    .route('/api/v1/files', createAccountFileRoutes(deps.accountFileService))

    /**
     * Provider routes are handled by the provider service.
     */
    .route('/api/v1/providers', createProviderRoutes(deps.providerService))

    /**
     * Voice Pack routes expose the enabled curated library for binding.
     */
    .route('/api/v1/voice-packs', createVoicePackRoutes(deps.voicePackService))

    /**
     * Chat routes are handled by the chat service.
     */
    .route('/api/v1/chats', createChatRoutes(deps.chatService))
    .route('/api/v1/sync', createSyncRoutes(deps.syncFeedService))

    .route('/api/v1/attachments', createAttachmentRoutes(deps.attachmentService))

    /**
     * V1 OpenAI-compatible and audio routes. The factory returns two
     * sibling routers because the audio surface deliberately lives outside
     * `/openai/` — its `/voices`, `/voices/streaming`, and `/models`
     * extensions aren't OpenAI public APIs.
     */
    .route('/api/v1/openai', v1Routes.openaiRoutes)
    .route('/api/v1/audio', v1Routes.audioRoutes)

    /**
     * Flux routes.
     */
    .route('/api/v1/flux', createFluxRoutes(deps.fluxService, deps.fluxTransactionService, deps.billingService))
    .route('/api/v1/payments', createPaymentRoutes(paymentReceipts))
    .route('/api/v1/llm-requests', createLlmRequestRoutes(deps.requestLogService))

    /**
     * Stripe routes.
     */
    .route('/api/v1/stripe', createStripeRoutes(
      deps.paymentService,
      deps.stripe,
      deps.redis,
      deps.configKV,
      deps.env,
      deps.otel?.revenue ?? null,
      deps.otel?.rateLimit ?? null,
      deps.productEventService,
    ))

    /**
     * RevenueCat webhook ingress and Capacitor reconciliation for the caller.
     */
    .route('/api/v1/revenuecat', createRevenuecatRoutes(
      deps.subscriptionSync,
      deps.accountEvents,
      deps.revenuecatSubscriber,
      deps.env,
      deps.otel?.rateLimit ?? null,
      deps.productEventService,
    ))

    /**
     * Apple IAP routes (StoreKit 2 JWS and Notifications V2).
     */
    .route('/api/v1/apple-iap', createAppleIapRoutes(
      deps.paymentService,
      deps.db,
      deps.appleIapVerifier,
      deps.configKV,
      deps.otel?.rateLimit ?? null,
      deps.env.APPLE_IAP_SANDBOX_USER_IDS,
      deps.productEventService,
    ))

    /**
     * Catch-all 404 in JSON. Replaces hono's default `text/html` "404 Not
     * Found" so unmatched routes (typos, stale email links, scanners) get a
     * structured response and a hint at where to go for the real product UI.
     */
    // eslint-disable-next-line no-restricted-syntax -- Known deviation in 2026-10-19-http-response-conventions.md: the API 404 adds `ui`.
    .notFound(c => c.json({
      error: 'NOT_FOUND',
      message: `No route matched ${c.req.method} ${new URL(c.req.url).pathname}. This is the airi-api server; the product UI lives at ${webAppUrl}.`,
      ui: webAppUrl,
    }, 404))

  const closeWebSockets = () => {
    for (const client of wss.clients)
      client.close(1001, 'Server shutting down')
    wss.close()
  }

  return { app: builtApp, injectWebSocket, closeWebSockets, drainVoiceUsage: () => voiceUsage.drain() }
}

function parseTtsSource(
  value: string | undefined,
  fallback: 'audio.speech.ws',
): 'audio.speech.ws' | 'chat_auto_tts' | 'manual_preview' | 'settings_test' {
  switch (value) {
    case 'chat_auto_tts':
    case 'manual_preview':
    case 'settings_test':
      return value
    default:
      return fallback
  }
}

/**
 * Normalizes the client-provided streaming TTS voice bucket for request telemetry.
 */
function parseTtsVoiceType(
  value: string | undefined,
): StreamingTtsVoiceType {
  switch (value) {
    case 'official_default':
    case 'official_selected':
    case 'custom_configured':
    case 'voice_pack':
      return value
    default:
      return 'unknown'
  }
}

export type AppType = Awaited<ReturnType<typeof buildApp>>['app']

export async function createApp() {
  initLogger(LoggerLevel.Debug, LoggerFormat.Pretty)
  injeca.setLogger(createLoggLogger(useLogger('injeca').useGlobalConfig()))
  injeca.getContainer().logging = true
  const logger = useLogger('app').useGlobalConfig()

  // Forward logg output to OpenTelemetry log exporter
  setGlobalHookPostLog((log) => {
    emitOtelLog(log.level, log.context, log.message, log.fields as Record<string, string | number | boolean>)
  })

  // NOTICE: OTel SDK lifecycle (start/shutdown) is owned entirely by
  // instrumentation.ts (preload). This factory only consumes the global
  // MeterProvider that the preload set up, builds metric handles, and primes
  // counters. No `on('stop', shutdown)` here — preload registers SIGTERM
  // / SIGINT to flush exporters on its own.
  const otel = injeca.provide('libs:otel', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn }) => initOtel(dependsOn.env),
  })

  const db = injeca.provide('datastore:db', {
    dependsOn: { env: parsedEnv, otel },
    build: async ({ dependsOn, on }) => {
      const { db: dbInstance, pool } = await initializeExternalDependency(
        'Database',
        logger,
        async (attempt) => {
          const connection = createDrizzle(dependsOn.env)

          try {
            await connection.db.execute('SELECT 1')
            logger.log(`Connected to database on attempt ${attempt}`)
            await migrateDatabase(connection.db)
            logger.log(`Applied schema on attempt ${attempt}`)
            return connection
          }
          catch (error) {
            await connection.pool.end()
            throw error
          }
        },
      )

      if (dependsOn.otel)
        registerDbPoolGauge(dependsOn.otel.database.poolConnections, pool)
      on('stop', () => pool.end())
      return dbInstance
    },
  })

  const redis = injeca.provide('datastore:redis', {
    dependsOn: { env: parsedEnv },
    build: async ({ dependsOn, on }) => {
      const redisInstance = await initializeExternalDependency(
        'Redis',
        logger,
        async (attempt) => {
          const instance = new Redis(dependsOn.env.REDIS_URL, { lazyConnect: true })

          try {
            await instance.connect()
            logger.log(`Connected to Redis on attempt ${attempt}`)
            return instance
          }
          catch (error) {
            instance.disconnect()
            throw error
          }
        },
      )

      on('stop', async () => {
        await redisInstance.quit()
      })
      return redisInstance
    },
  })

  const objectStore = injeca.provide('datastore:objectStore', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn, on }) => {
      const store = createS3ObjectStore(dependsOn.env)
      on('stop', () => store.dispose())
      return store
    },
  })

  const configKV = injeca.provide('datastore:configKV', {
    dependsOn: { db, redis },
    build: ({ dependsOn }) => createConfigKVService(createConfigKVStore(dependsOn.db, dependsOn.redis)),
  })

  const posthogSink = injeca.provide('services:posthogSink', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn, on }) => {
      const { POSTHOG_API_HOST: host, POSTHOG_PROJECT_KEY: projectKey } = dependsOn.env
      if (!projectKey)
        return null
      const sink = createPosthogSink({ projectKey, host })
      on('stop', () => sink.shutdown())
      return sink
    },
  })

  const productEventService = injeca.provide('services:productEvents', {
    dependsOn: { posthogSink },
    build: ({ dependsOn }) => createProductEventService(dependsOn.posthogSink),
  })

  const attachmentService = injeca.provide('services:attachments', {
    dependsOn: { db, objectStore },
    build: ({ dependsOn }) => createAttachmentService(dependsOn.db, dependsOn.objectStore),
  })

  const characterService = injeca.provide('services:characters', {
    dependsOn: { db, otel },
    build: ({ dependsOn }) => createCharacterService(dependsOn.db, dependsOn.otel?.engagement),
  })

  // Envelope crypto for at-rest upstream key decryption. Shared by provider
  // config rows, the LLM router (HTTP chat / TTS), and the audio-speech-ws
  // proxy (streaming TTS) so a single master-key change rotates every surface.
  const envelopeCrypto = injeca.provide('libs:envelopeCrypto', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn }) => createEnvelopeCrypto({
      masterKey: dependsOn.env.LLM_ROUTER_MASTER_KEY,
      previousMasterKey: dependsOn.env.LLM_ROUTER_MASTER_KEY_PREVIOUS,
    }),
  })

  // Secret settings are sealed with the same envelope key as the upstream keys.
  const documentStores = injeca.provide('services:documentStores', {
    dependsOn: { db, envelopeCrypto },
    build: ({ dependsOn }) => createDocumentStores(dependsOn.db, dependsOn.envelopeCrypto),
  })

  // The routes of older clients for provider connections write the `providers` setting document.
  const providerService = injeca.provide('services:providers', {
    dependsOn: { db, documentStores },
    build: ({ dependsOn }) => createProviderService(dependsOn.db, dependsOn.documentStores.setting),
  })

  const chatService = injeca.provide('services:chats', {
    dependsOn: { db, otel, configKV },
    build: ({ dependsOn }) => createChatService(dependsOn.db, dependsOn.otel?.engagement, {
      maxChangeRowsPerWrite: () => dependsOn.configKV.getOrThrow('SYNC_MAX_CHANGE_ROWS_PER_WRITE'),
    }),
  })

  const accountFileService = injeca.provide('services:accountFile', {
    dependsOn: { db, objectStore, configKV },
    build: ({ dependsOn }) => createAccountFileService(
      dependsOn.db,
      dependsOn.objectStore,
      createUploadSessionService(dependsOn.objectStore),
      () => dependsOn.configKV.getOrThrow('ACCOUNT_FILE_LIMITS'),
    ),
  })

  const displayModelService = injeca.provide('services:displayModel', {
    dependsOn: { db, objectStore, configKV },
    build: ({ dependsOn }) => createDisplayModelService(
      dependsOn.db,
      dependsOn.objectStore,
      createUploadSessionService(dependsOn.objectStore),
      undefined,
      () => dependsOn.configKV.getOrThrow('DISPLAY_MODEL_PREVIEW_MAX_BYTES'),
    ),
  })

  const syncFeedService = injeca.provide('services:syncFeed', {
    dependsOn: { db, chatService, documentStores, accountFileService, displayModelService, otel },
    build: ({ dependsOn }) => createSyncFeedService(dependsOn.db, dependsOn.chatService, [
      ...documentFeedSources(documentKinds(dependsOn.documentStores)),
      { category: 'file', changeSetKey: 'files', readItems: (tx, ownerId, ids) => dependsOn.accountFileService.readSyncFiles(tx, ownerId, ids) },
      {
        category: 'display-model',
        changeSetKey: 'displayModels',
        readItems: (tx, ownerId, ids) => dependsOn.displayModelService.readSyncModels(tx, ownerId, ids),
        backfillChanges: (tx, ownerId) => dependsOn.displayModelService.backfillChanges(tx, ownerId),
      },
    ], dependsOn.otel?.sync),
  })

  const stripe = injeca.provide('libs:stripe', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn }) => {
      // Stripe SDK is optional — when STRIPE_SECRET_KEY is unset (dev/CI)
      // billing routes degrade gracefully.
      return dependsOn.env.STRIPE_SECRET_KEY ? new Stripe(dependsOn.env.STRIPE_SECRET_KEY) : null
    },
  })

  const appleIapVerifier = injeca.provide('services:appleIapVerifier', {
    dependsOn: { env: parsedEnv },
    build: async ({ dependsOn }) => {
      if (dependsOn.env.APPLE_IAP_APPS.length === 0)
        return null
      try {
        return await createAppleIapVerifier({
          apps: dependsOn.env.APPLE_IAP_APPS,
          env: dependsOn.env.APPLE_IAP_ENV,
          allowSandbox: dependsOn.env.APPLE_IAP_SANDBOX_USER_IDS.length > 0,
        })
      }
      catch (error) {
        useLogger().withError(error).error('Failed to create Apple IAP verifier')
        return null
      }
    },
  })

  const fluxTransactionService = injeca.provide('services:fluxTransaction', {
    dependsOn: { db },
    build: ({ dependsOn }) => createFluxTransactionService(dependsOn.db),
  })

  const fluxService = injeca.provide('services:flux', {
    dependsOn: { db, redis, configKV },
    build: ({ dependsOn }) => createFluxService(dependsOn.db, dependsOn.redis, dependsOn.configKV),
  })

  const requestLogService = injeca.provide('services:requestLog', {
    dependsOn: { db },
    build: ({ dependsOn }) => createRequestLogService(dependsOn.db),
  })

  const voicePackService = injeca.provide('services:voicePack', {
    dependsOn: { db },
    build: ({ dependsOn }) => createVoicePackService(dependsOn.db),
  })

  const providerCatalogService = injeca.provide('services:providerCatalog', {
    dependsOn: { db },
    build: ({ dependsOn }) => createProviderCatalogService(dependsOn.db),
  })

  const billingService = injeca.provide('services:billing', {
    dependsOn: { db, redis, configKV, otel },
    build: ({ dependsOn }) => createBillingService(dependsOn.db, dependsOn.redis, dependsOn.configKV, dependsOn.otel?.revenue),
  })

  const llmBilling = injeca.provide('services:llmBilling', {
    dependsOn: { billingService, otel },
    build: ({ dependsOn }) => createLlmBillingService(dependsOn.billingService, dependsOn.otel?.revenue),
  })

  const paymentService = injeca.provide('services:payment', {
    dependsOn: { db, billingService },
    build: ({ dependsOn }) => createPaymentService(dependsOn.db, dependsOn.billingService),
  })

  const revenuecatSubscriber = injeca.provide('adapters:revenuecatSubscriber', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn }) => createRevenuecatSubscriberClient({
      apiKey: dependsOn.env.REVENUECAT_V2_API_KEY ?? null,
      projectId: dependsOn.env.REVENUECAT_PROJECT_ID ?? null,
      environment: dependsOn.env.REVENUECAT_ENVIRONMENT,
      sandboxUserIds: dependsOn.env.REVENUECAT_SANDBOX_USER_IDS,
      sellsSubscriptions: Boolean(dependsOn.env.REVENUECAT_WEBHOOK_AUTH || dependsOn.env.REVENUECAT_WEBHOOK_SECRET),
    }),
  })

  // Producer of the account events stream that Cloud turns into notifications.
  const accountEvents = injeca.provide('adapters:accountEvents', {
    dependsOn: { redis },
    build: ({ dependsOn }) => createStreamPublisher(dependsOn.redis, accountEventsStream),
  })

  const subscriptionSync = injeca.provide('services:revenuecatSubscriptionSync', {
    dependsOn: { billingService, configKV, revenuecatSubscriber },
    build: ({ dependsOn }) => createRevenuecatSubscriptionSync(
      dependsOn.billingService,
      dependsOn.configKV,
      dependsOn.revenuecatSubscriber,
    ),
  })

  const internalRequestSigner = injeca.provide('security:internalRequestSigner', {
    dependsOn: { env: parsedEnv },
    build: ({ dependsOn }) => createInternalRequestSigner({
      issuer: INTERNAL_SERVICES.API,
      privateKey: dependsOn.env.INTERNAL_AUTH_PRIVATE_KEY,
    }),
  })

  const authInternalClient = injeca.provide('adapters:authInternalClient', {
    dependsOn: { env: parsedEnv, internalRequestSigner },
    build: ({ dependsOn }) => createAuthInternalClient(
      dependsOn.env.AUTH_SERVER_INTERNAL_URL ?? dependsOn.env.AUTH_SERVER_URL,
      dependsOn.internalRequestSigner,
    ),
  })

  // Delegates cleanup to each business service's `deleteAllForUser(userId)`.
  // Auth publishes `user.deleted` to `account-events`; the stream consumer runs
  // `softDeleteAll` asynchronously without republishing the event.
  const userDeletionService = injeca.provide('services:userDeletion', {
    dependsOn: { paymentService, fluxService, providerService, characterService, documentStores, accountFileService, chatService, attachmentService },
    build: ({ dependsOn }) => {
      const service = createUserDeletionService()
      // priority: 20 = financial / cache state (Flux balance + Redis),
      //           30 = pure DB soft-delete (no external touch).
      service.register({ name: 'payment', priority: 30, softDelete: ({ userId }) => dependsOn.paymentService.deleteAllForUser(userId) })
      service.register({ name: 'flux', priority: 20, softDelete: ({ userId }) => dependsOn.fluxService.deleteAllForUser(userId) })
      service.register({ name: 'providers', priority: 30, softDelete: ({ userId }) => dependsOn.providerService.deleteAllForUser(userId) })
      service.register({ name: 'characters', priority: 30, softDelete: ({ userId }) => dependsOn.characterService.deleteAllForUser(userId) })
      for (const { category, store } of documentKinds(dependsOn.documentStores))
        service.register({ name: `documents:${category}`, priority: 30, softDelete: ({ userId }) => store.deleteAllForUser(userId) })
      service.register({ name: 'files', priority: 30, softDelete: ({ userId }) => dependsOn.accountFileService.deleteAllForUser(userId) })
      service.register({ name: 'chats', priority: 30, softDelete: ({ userId }) => dependsOn.chatService.deleteAllForUser(userId) })
      service.register({ name: 'attachments', priority: 30, softDelete: ({ userId }) => dependsOn.attachmentService.deleteAllForUser(userId) })
      return service
    },
  })

  const streamConsumers = injeca.provide('consumers:streams', {
    dependsOn: { env: parsedEnv, db, redis, userDeletionService, productEventService, documentStores, displayModelService, accountFileService },
    build: ({ dependsOn, on }) => {
      const consumerName = dependsOn.env.RAILWAY_REPLICA_ID ?? `${dependsOn.env.OTEL_SERVICE_NAME}-${nanoid(8)}`
      const consumers = createApiStreamConsumers({
        redis: dependsOn.redis,
        userDeletionService: dependsOn.userDeletionService,
        productEventService: dependsOn.productEventService,
        // The stores and services of the account sync, so the devices of the account receive each item that the market writes.
        marketItemService: createMarketItemService(dependsOn.db, {
          character: createCharacterCardMarketHome(dependsOn.db, dependsOn.documentStores['character-card']),
          model: dependsOn.displayModelService.marketHome(),
          background: dependsOn.accountFileService.marketHome(),
          voice: createVoiceMarketHome(dependsOn.db, dependsOn.documentStores.voice),
        }),
        consumerName,
      })
      on('start', () => consumers.start())
      on('stop', () => consumers.stop())
      return consumers
    },
  })

  const speechBilling = injeca.provide('services:speechBilling', {
    dependsOn: { billingService, configKV, otel },
    build: ({ dependsOn }) => new SpeechBilling(dependsOn.billingService, dependsOn.configKV, dependsOn.otel?.revenue),
  })

  // Redis coordinates upstream pool capacity across API replicas.
  const ttsConcurrencyLedger = injeca.provide('services:ttsConcurrencyLedger', {
    dependsOn: { redis },
    build: ({ dependsOn }) => createConcurrencyLedger(dependsOn.redis),
  })

  const llmRouter = injeca.provide('services:llmRouter', {
    dependsOn: { configKV, envelopeCrypto, otel, redis, ttsConcurrencyLedger },
    build: ({ dependsOn }) => createLlmRouterService({
      configKV: dependsOn.configKV,
      envelopeCrypto: dependsOn.envelopeCrypto,
      gatewayMetrics: dependsOn.otel?.gateway ?? null,
      redis: dependsOn.redis,
      concurrencyLedger: dependsOn.ttsConcurrencyLedger,
    }),
  })

  await injeca.start()
  const resolved = await injeca.resolve({
    objectStore,
    db,
    attachmentService,
    documentStores,
    characterService,
    chatService,
    syncFeedService,
    providerService,
    fluxService,
    fluxTransactionService,
    requestLogService,
    voicePackService,
    displayModelService,
    accountFileService,
    productEventService,
    paymentService,
    subscriptionSync,
    accountEvents,
    internalRequestSigner,
    authInternalClient,
    streamConsumers,
    appleIapVerifier,
    stripe,
    billingService,
    llmBilling,
    speechBilling,
    configKV,
    envelopeCrypto,
    redis,
    env: parsedEnv,
    otel,
    userDeletionService,
    revenuecatSubscriber,
    llmRouter,
    providerCatalogService,
    ttsConcurrencyLedger,
  })
  if (resolved.otel) {
    registerTtsPoolGauge(resolved.otel.gateway.poolInflight, resolved.ttsConcurrencyLedger, resolved.otel.observability.metricReadErrors)
    registerWsOnlineUsersGauge(resolved.otel.engagement.wsUsersOnline, resolved.redis, resolved.otel.observability.metricReadErrors)
  }

  const appDeps = {
    db: resolved.db,
    attachmentService: resolved.attachmentService,
    documentStores: resolved.documentStores,
    characterService: resolved.characterService,
    chatService: resolved.chatService,
    syncFeedService: resolved.syncFeedService,
    providerService: resolved.providerService,
    fluxService: resolved.fluxService,
    fluxTransactionService: resolved.fluxTransactionService,
    paymentService: resolved.paymentService,
    subscriptionSync: resolved.subscriptionSync,
    accountEvents: resolved.accountEvents,
    internalRequestSigner: resolved.internalRequestSigner,
    authInternalClient: resolved.authInternalClient,
    appleIapVerifier: resolved.appleIapVerifier,
    stripe: resolved.stripe,
    voicePackService: resolved.voicePackService,
    displayModelService: resolved.displayModelService,
    accountFileService: resolved.accountFileService,
    billingService: resolved.billingService,
    llmBilling: resolved.llmBilling,
    speechBilling: resolved.speechBilling,
    requestLogService: resolved.requestLogService,
    productEventService: resolved.productEventService,
    configKV: resolved.configKV,
    envelopeCrypto: resolved.envelopeCrypto,
    redis: resolved.redis,
    env: resolved.env,
    otel: resolved.otel,
    userDeletionService: resolved.userDeletionService,
    revenuecatSubscriber: resolved.revenuecatSubscriber,
    llmRouter: resolved.llmRouter,
    providerCatalogService: resolved.providerCatalogService,
  }

  const { app, injectWebSocket, closeWebSockets, drainVoiceUsage } = await buildApp(appDeps)

  logger.withFields({ role: 'api', hostname: resolved.env.HOST, port: resolved.env.PORT }).log('Server started')

  return {
    app,
    injectWebSocket,
    closeWebSockets,
    drainVoiceUsage,
    port: resolved.env.PORT,
    hostname: resolved.env.HOST,
    stop: () => injeca.stop(),
  }
}
