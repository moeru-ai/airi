import type { RequestObservation } from '../../../../../services/domain/generation-observation'
import type { UsageInfo } from '../../../../../services/domain/generation-usage'
import type { ChatAppSurface } from '../../analytics'
import type { GatewayCallback } from '../../gateway'
import type { V1RouteDeps } from '../../types'

import { useLogger } from '@guiiai/logg'
import { ApiError, createBadGatewayError } from '@proj-airi/backend-shared/http'
import { EventSourceParserStream } from '@xsai/shared-stream'
import { array, nullish, object, safeParse, string, unknown } from 'valibot'

import { extractUsageFromBody } from '../../../../../services/domain/generation-usage'
import { captureErrorMessage, captureErrorResponse, captureRequestContent, captureResponseText, createResponseContentCapture } from '../../../../../services/domain/request-content'
import { nanoid } from '../../../../../utils/id'
import { buildSafeErrorResponseHeaders, buildSafeResponseHeaders } from '../../http/response'
import { createOpenAiRouteBilling } from '../../middlewares/billing'
import { createRouteTelemetry, newRouteContext } from '../../middlewares/telemetry'
import { resolveModelAliasPlan, routeModelAliasCandidates } from '../../model-routing'
import { createUserConcurrencyGuard } from '../../user-concurrency'

type ChatBilling = ReturnType<typeof createOpenAiRouteBilling>
type ChatBillingPolicy = Awaited<ReturnType<ChatBilling['authorizeChat']>>
type RouteTelemetry = ReturnType<typeof createRouteTelemetry>

const toolCallDeltaSchema = object({
  function: nullish(object({
    name: nullish(string()),
    arguments: nullish(string()),
  })),
})

const outputChunkSchema = object({
  choices: array(object({
    delta: object({
      content: nullish(string()),
      reasoning: nullish(string()),
      reasoning_content: nullish(string()),
      tool_calls: nullish(array(toolCallDeltaSchema)),
    }),
  })),
})

export interface ChatCompletionsOperationRequest {
  userId: string
  body: Record<string, unknown>
  inputTextChars?: number
  sessionId?: string
  roundId?: string
  appSurface?: ChatAppSurface
  abortSignal?: AbortSignal
}

export function chatCompletions(deps: V1RouteDeps): GatewayCallback<'chat-completions.create'> {
  const logger = useLogger('v1-completions').useGlobalConfig()
  const telemetry = createRouteTelemetry({
    genAi: deps.genAi,
    requestLogService: deps.requestLogService,
  })
  const billing = createOpenAiRouteBilling(deps)
  const concurrency = createUserConcurrencyGuard(deps.redis, {
    onRejected: () => {
      deps.gatewayMetrics?.securityBlocked.add(1, { reason: 'concurrency_limit', protocol: 'chat-completions' })
    },
  })

  return async (context) => {
    const input = context.input
    // Generated up-front so incoming, completion, partial-debit, debit-failure,
    // and request-log entries all carry the same correlation id. Re-used as
    // the billing requestId (both streaming and non-streaming branches) for
    // DB-level idempotency.
    const requestId = nanoid()

    const billingPolicy = await billing.authorizeChat(input.userId)
    const releaseSlot = await concurrency.acquire(input.userId)
    let handoffToStream = false
    try {
      const body = input.body
      const requestedAlias = typeof body.model === 'string' && body.model.length > 0 ? body.model : 'auto'
      const aliasPlan = await resolveModelAliasPlan(deps, requestedAlias, { protocol: 'chat-completions' })
      let requestModel = aliasPlan.modelIds[0]

      const stream = !!body.stream
      logger.withFields({
        requestId,
        userId: input.userId,
        model: requestModel,
        stream,
        messageCount: Array.isArray(body.messages) ? body.messages.length : undefined,
      }).log('chat completion request')
      const startedAt = Date.now()
      await deps.requestLogService.beginRequest({ userId: input.userId, requestId, model: requestModel, requestedModel: requestedAlias, protocol: 'chat-completions', stream, sessionId: input.sessionId, interactionId: input.roundId, dimensions: { appSurface: input.appSurface }, status: 0, durationMs: 0, prompt: captureRequestContent(body) })
      const attempts = deps.requestLogService.observeAttempts(input.userId, requestId)

      // Server-connection attrs come from the router (which knows the actual
      // upstream baseURL it dispatched to) — it enriches the active span with
      // its own `airi.gen_ai.gateway.*` attrs on success.
      const span = telemetry.startGenerationSpan({ model: requestModel, stream, operation: 'chat' })

      // Router throws ApiError (502/503/504/400) on full exhaustion or unknown
      // model. We do NOT catch here — global app.onError renders the ApiError
      // shape. Span is closed inside the catch so failures show up in traces.
      // NOTICE:
      // Propagate the client disconnect signal so an upstream LLM call doesn't
      // keep generating tokens (and burning paid upstream quota) after the
      // caller hangs up. Without this the streaming-cancel path records
      // fluxConsumed: 0 while real cost was incurred — a silent revenue leak.
      // Source: codex review 2026-05-15 HIGH #1.
      const clientAbort = input.abortSignal
      let routeCtx = newRouteContext()
      let response: Response
      try {
        const routed = await telemetry.runWithSpan(span, () =>
          routeModelAliasCandidates({
            deps,
            body,
            modelIds: aliasPlan.modelIds,
            routeCtx,
            abortSignal: clientAbort,
            attempts,
            authorizeDispatch: route => billing.authorizeDispatch(billingPolicy, route),
          }))
        response = routed.response
        routeCtx = routed.routeCtx
        requestModel = routed.modelId
      }
      catch (err) {
        let status: number = err instanceof ApiError ? err.statusCode : 500
        if (clientAbort?.aborted)
          status = 499
        telemetry.failSpan(span, 'Router exhausted or unknown model')
        telemetry.recordMetrics({ model: requestModel, status, type: 'chat', provider: routeCtx.provider, durationMs: Date.now() - startedAt, fluxConsumed: 0 })
        telemetry.recordRequestLog({ userId: input.userId, requestId, model: requestModel, requestedModel: requestedAlias, protocol: 'chat-completions', stream, sessionId: input.sessionId, gateway: routeCtx.provider, upstreamModel: routeCtx.upstreamModel, status, durationMs: Date.now() - startedAt, errorBody: captureErrorMessage(err) })
        throw err
      }

      const durationMs = Date.now() - startedAt
      const observation: RequestObservation = {
        startedAt: new Date(startedAt),
        attemptId: routeCtx.attemptId,
        status: response.status,
        durationMs,
        protocol: 'chat-completions',
        stream,
        requestedModel: requestedAlias,
        sessionId: input.sessionId,
        gateway: routeCtx.provider,
        upstreamModel: routeCtx.upstreamModel,
        routing: { triedUpstreams: routeCtx.triedUpstreams, triedKeys: routeCtx.triedKeys, lastStatus: routeCtx.lastStatus ?? undefined },
      }
      telemetry.setHttpStatus(span, response.status)
      if (!response.ok) {
        observation.errorBody = routeCtx.errorBody ?? await captureErrorResponse(response.clone())
        telemetry.recordRequestLog({ ...observation, userId: input.userId, requestId, model: requestModel })
        telemetry.failSpan(span, `Gateway ${response.status}`)
        telemetry.recordMetrics({ model: requestModel, status: response.status, type: 'chat', provider: routeCtx.provider, durationMs, fluxConsumed: 0 })
        logger.withFields({ requestId, userId: input.userId, model: requestModel, status: response.status, durationMs })
          .warn('chat completion delivered with upstream error status')

        return new Response(response.body, {
          status: response.status,
          headers: buildSafeErrorResponseHeaders(response),
        })
      }

      if (stream) {
        if (!response.body)
          throw createBadGatewayError('Chat upstream returned no body')
        const streamResponse = streamChatCompletion({
          observation,
          deps,
          response,
          span,
          startedAt,
          durationMs,
          requestId,
          userId: input.userId,
          requestModel,
          routeCtxProvider: routeCtx.provider,
          inputTextChars: input.inputTextChars ?? 0,
          releaseSlot,
          billing,
          billingPolicy,
          telemetry,
          logger,
        })
        handoffToStream = true
        return streamResponse
      }

      return await completeNonStreamingChat({
        observation,
        startedAt,
        deps,
        response,
        span,
        durationMs,
        requestId,
        userId: input.userId,
        requestModel,
        routeCtxProvider: routeCtx.provider,
        billing,
        billingPolicy,
        telemetry,
        logger,
      })
    }
    finally {
      if (!handoffToStream)
        await releaseSlot()
    }
  }
}

function streamChatCompletion(input: {
  observation: RequestObservation
  deps: V1RouteDeps
  response: Response
  span: Parameters<RouteTelemetry['endSpan']>[0]
  startedAt: number
  durationMs: number
  requestId: string
  userId: string
  requestModel: string
  routeCtxProvider: string
  inputTextChars: number
  releaseSlot: () => Promise<void>
  billing: ChatBilling
  billingPolicy: ChatBillingPolicy
  telemetry: RouteTelemetry
  logger: ReturnType<typeof useLogger>
}) {
  // Streaming: return response immediately, bill after stream ends
  const { readable, writable } = new TransformStream()
  const reader = input.response.body!.getReader()
  const writer = writable.getWriter()
  const decoder = new TextDecoder()
  let usage: UsageInfo = {}
  let receivedDone = false
  let invalidReceipt = false
  let firstChunkAt = Number.NaN
  let deliveredOutputChars = 0
  let deliveredChunks = 0
  const content = createResponseContentCapture()
  let streamError = false
  // Parse a bounded copy for accounting while forwarding the original bytes, including keep-alives.
  const parser = new EventSourceParserStream({
    onError: () => {
      invalidReceipt = true
    },
  })
  const parserWriter = parser.writable.getWriter()
  const events = parser.readable.getReader()
  // Track delivered output characters strictly from chunks whose downstream write succeeded.
  const deliveredParser = new EventSourceParserStream({ onError: () => {} })
  const deliveredWriter = deliveredParser.writable.getWriter()
  const deliveredEvents = deliveredParser.readable.getReader()
  const deliveredObservation = (async () => {
    while (true) {
      const { done, value } = await deliveredEvents.read()
      if (done)
        break
      if (value.data === '[DONE]')
        continue
      try {
        const body: unknown = JSON.parse(value.data)
        const output = safeParse(outputChunkSchema, body)
        if (output.success) {
          for (const { delta } of output.output.choices) {
            if (delta.content)
              deliveredOutputChars += delta.content.length
            if (delta.reasoning)
              deliveredOutputChars += delta.reasoning.length
            if (delta.reasoning_content)
              deliveredOutputChars += delta.reasoning_content.length
            if (delta.tool_calls?.length) {
              for (const toolCall of delta.tool_calls) {
                if (toolCall.function?.name)
                  deliveredOutputChars += toolCall.function.name.length
                if (toolCall.function?.arguments)
                  deliveredOutputChars += toolCall.function.arguments.length
              }
            }
          }
        }
      }
      catch {
        // Malformed frames are already surfaced by the primary usage parser.
      }
    }
  })()
  const usageObservation = (async () => {
    while (true) {
      const { done, value } = await events.read()
      if (done)
        break
      if (receivedDone)
        continue
      if (value.data === '[DONE]') {
        receivedDone = true
        continue
      }
      content.append(value.data)
      try {
        const body: unknown = JSON.parse(value.data)
        const failure = safeParse(object({ error: unknown() }), body)
        if (failure.success) {
          streamError = true
          input.observation.errorBody = captureRequestContent(body)
        }
        const output = safeParse(outputChunkSchema, body)
        if (!Number.isFinite(firstChunkAt) && output.success && output.output.choices.some(({ delta }) => delta.content || delta.reasoning || delta.reasoning_content || delta.tool_calls?.length)) {
          firstChunkAt = Date.now()
          input.telemetry.recordFirstToken({ firstChunkAt, model: input.requestModel, provider: input.routeCtxProvider, startedAt: input.startedAt, operation: 'chat' })
        }
        const observed = extractUsageFromBody(body)
        if (observed.generationId !== undefined) {
          if (usage.generationId !== undefined && observed.generationId !== usage.generationId)
            invalidReceipt = true
          else
            usage.generationId = observed.generationId
        }
        usage = { ...usage, ...Object.fromEntries(Object.entries(observed).filter(([key, value]) => key !== 'generationId' && value != null)) }
      }
      catch (error) {
        invalidReceipt = true
        input.observation.errorBody = captureResponseText(value.data)
        input.logger.withError(error).warn('Invalid chat usage frame')
      }
    }
  })()
  let downstreamCancelled = false
  let abortingDownstream = false
  void writer.closed.catch(() => {
    if (abortingDownstream)
      return
    downstreamCancelled = true
    return reader.cancel().catch(error => input.logger.withError(error).warn('Failed to cancel chat reader'))
  })
  let streamCompleted = false
  let streamInterrupted = false
  let interruptedByClient = false

  // Process stream in background
  ;(async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (downstreamCancelled)
          throw new Error('Chat downstream cancelled')
        if (done) {
          streamCompleted = true
          break
        }
        const text = decoder.decode(value, { stream: true })
        await parserWriter.write(text)
        await writer.write(value)
        deliveredChunks += 1
        await deliveredWriter.write(text)
        if (receivedDone) {
          streamCompleted = true
          break
        }
      }
    }
    catch (err) {
      streamInterrupted = true
      interruptedByClient = downstreamCancelled
      input.observation.errorBody ??= captureErrorMessage(err)
      input.telemetry.recordStreamInterrupted({
        model: input.requestModel,
        span: input.span,
        stage: Number.isFinite(firstChunkAt) ? 'mid_stream' : 'before_first_chunk',
      })

      abortingDownstream = true
      try {
        await writer.abort(err)
      }
      catch (abortErr) {
        input.logger.withError(abortErr).warn('Failed to abort stream writer after upstream interruption')
      }

      input.logger.withError(err).warn('Upstream stream interrupted before completion')
      return
    }
    finally {
      const observation: RequestObservation = {
        ...input.observation,
        durationMs: Date.now() - input.startedAt,
        status: streamInterrupted ? (interruptedByClient ? 499 : 502) : input.response.status,
        timeToFirstTokenMs: Number.isFinite(firstChunkAt) ? firstChunkAt - input.startedAt : undefined,
      }
      await parserWriter.close()
      await usageObservation
      await deliveredWriter.close()
      await deliveredObservation
      observation.completion = content.snapshot(receivedDone && !streamInterrupted && !invalidReceipt)
      observation.errorBody = input.observation.errorBody
      if (!streamInterrupted && (!receivedDone || invalidReceipt)) {
        observation.state = 'interrupted'
        observation.errorBody ??= captureRequestContent({ message: receivedDone ? 'Chat stream contained invalid generation evidence' : 'Chat stream ended before [DONE]' })
      }
      if (streamError)
        observation.state = 'failed'
      parserWriter.releaseLock()
      events.releaseLock()
      deliveredWriter.releaseLock()
      deliveredEvents.releaseLock()
      if (streamError && !streamInterrupted) {
        await writer.close().catch(err => input.logger.withError(err).warn('Failed to close stream writer'))
      }
      if (streamInterrupted || streamError) {
        let cancelledFeeFlux = 0
        if (streamInterrupted && interruptedByClient && deliveredChunks > 0 && deliveredOutputChars > 0) {
          try {
            const cancelledPrice = input.billing.priceCancelledStreamUsage({
              inputTextChars: input.inputTextChars,
              outputChars: deliveredOutputChars,
              generationId: usage.generationId,
              requestId: input.requestId,
            }, input.billingPolicy, input.routeCtxProvider)
            cancelledFeeFlux = await input.billing.settleChat({
              ...usage,
              ...cancelledPrice,
              userId: input.userId,
              requestId: input.requestId,
              model: input.requestModel,
              stage: 'streaming',
              logger: input.logger,
            })
            input.telemetry.recordUsageOnSpan(input.span, { ...usage, fluxConsumed: cancelledFeeFlux })
          }
          catch (err) {
            input.logger.withError(err).withFields({ userId: input.userId, requestId: input.requestId }).warn('Failed to settle cancelled chat stream estimate')
          }
        }
        input.telemetry.endSpan(input.span)
        input.telemetry.recordMetrics({ model: input.requestModel, status: observation.status, type: 'chat', provider: input.routeCtxProvider, durationMs: observation.durationMs, fluxConsumed: cancelledFeeFlux })
        input.telemetry.recordRequestLog({ ...observation, ...usage, userId: input.userId, requestId: input.requestId, model: input.requestModel })
      }
      else if (streamCompleted) {
        try {
          await writer.close()
        }
        catch (err) {
          input.logger.withError(err).warn('Failed to close stream writer')
        }

        const price = input.billing.priceChatUsage(usage, input.billingPolicy, input.routeCtxProvider)
        const fluxConsumed = price.amount

        // Debit flux via DB transaction (source of truth)
        // NOTICE: streaming response is already sent, so we cannot reject on failure.
        // Log at error level so unpaid usage is visible in monitoring/alerts.
        //
        // Settlement retains pending evidence on failure. Partial debits
        // return `charged < requested` and increment `fluxUnbilled`.
        let feeFlux = 0
        try {
          feeFlux = await input.billing.settleChat({
            userId: input.userId,
            ...price,
            pendingReason: invalidReceipt || !receivedDone ? 'incomplete_or_invalid_stream' : undefined,
            requestId: input.requestId,
            model: input.requestModel,
            stage: 'streaming',
            logger: input.logger,
            ...usage,
          })
        }
        catch (err) {
          // Real revenue leak: streaming response already sent (HTTP 200,
          // tokens delivered), so this catch produces no 5xx and no DB
          // latency spike on the request path. Without a dedicated counter,
          // the failure is silent. Page on any sustained `increase()`.
          input.billing.recordChatDebitFailure({ amount: fluxConsumed, model: input.requestModel, stage: 'streaming' })
          input.logger.withError(err).withFields({ userId: input.userId, fluxConsumed, requestId: input.requestId }).error('Failed to debit flux after streaming — unpaid usage')
        }

        input.telemetry.recordUsageOnSpan(input.span, { ...usage, fluxConsumed: feeFlux })
        input.telemetry.endSpan(input.span)
        input.telemetry.recordMetrics({ ...usage, costUsd: price.costReceipt.usage.costUsd, model: input.requestModel, status: input.response.status, type: 'chat', provider: input.routeCtxProvider, durationMs: input.durationMs, fluxConsumed: feeFlux })

        input.telemetry.recordRequestLog({
          ...observation,
          ...usage,
          requestId: input.requestId,
          userId: input.userId,
          model: input.requestModel,
          status: input.response.status,
          durationMs: observation.durationMs,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
        })

        input.logger.withFields({
          requestId: input.requestId,
          userId: input.userId,
          model: input.requestModel,
          status: input.response.status,
          durationMs: input.durationMs,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          fluxConsumed: feeFlux,
          stream: true,
        }).log('chat completion delivered')
      }
      await reader.cancel().catch(error => input.logger.withError(error).warn('Failed to close chat reader'))
      reader.releaseLock()
      writer.releaseLock()
      await input.releaseSlot()
    }
  })()

  const headers = buildSafeResponseHeaders(input.response)
  // DONE can close the stream before upstream EOF, so the upstream length is not authoritative.
  headers.delete('content-length')
  return new Response(readable, {
    status: input.response.status,
    headers,
  })
}

async function completeNonStreamingChat(input: {
  observation: RequestObservation
  startedAt: number
  deps: V1RouteDeps
  response: Response
  span: Parameters<RouteTelemetry['endSpan']>[0]
  durationMs: number
  requestId: string
  userId: string
  requestModel: string
  routeCtxProvider: string
  billing: ChatBilling
  billingPolicy: ChatBillingPolicy
  telemetry: RouteTelemetry
  logger: ReturnType<typeof useLogger>
}) {
  // Non-streaming: parse response, bill, then return.
  // Parse failure records the request before it bubbles up.
  let responseBody: unknown
  let responseText: string | undefined
  try {
    responseText = await input.response.text()
    responseBody = JSON.parse(responseText)
    input.observation.completion = captureRequestContent(responseBody)
  }
  catch (error) {
    input.observation.errorBody = responseText === undefined ? captureErrorMessage(error) : captureResponseText(responseText)
    const observation = { ...input.observation, status: 502, durationMs: Date.now() - input.startedAt }
    input.telemetry.failSpan(input.span, 'Failed to parse upstream response body')
    input.telemetry.recordRequestLog({ ...observation, userId: input.userId, requestId: input.requestId, model: input.requestModel })
    input.telemetry.recordMetrics({ model: input.requestModel, status: 502, type: 'chat', provider: input.routeCtxProvider, durationMs: input.durationMs, fluxConsumed: 0 })
    throw createBadGatewayError('Invalid Chat Completions JSON response')
  }
  const usage = extractUsageFromBody(responseBody)
  const observation = { ...input.observation, durationMs: Date.now() - input.startedAt }
  const price = input.billing.priceChatUsage(usage, input.billingPolicy, input.routeCtxProvider)

  // The upstream cost is already incurred. Settlement retains evidence and
  // reports partial debits through `fluxUnbilled`, as in the streaming path.
  let feeFlux = 0
  try {
    feeFlux = await input.billing.settleChat({
      userId: input.userId,
      ...price,
      requestId: input.requestId,
      model: input.requestModel,
      stage: 'non_streaming',
      logger: input.logger,
      ...usage,
    })
  }
  catch (error) {
    const status = error instanceof ApiError ? error.statusCode : 500
    observation.errorBody = captureErrorMessage(error)
    input.telemetry.recordRequestLog({ ...observation, ...usage, status, userId: input.userId, requestId: input.requestId, model: input.requestModel })
    input.telemetry.failSpan(input.span, 'Chat settlement failed')
    input.telemetry.recordMetrics({ ...usage, costUsd: price.costReceipt.usage.costUsd, model: input.requestModel, status, type: 'chat', provider: input.routeCtxProvider, durationMs: observation.durationMs, fluxConsumed: feeFlux })
    throw error
  }
  input.telemetry.recordRequestLog({ ...observation, ...usage, userId: input.userId, requestId: input.requestId, model: input.requestModel })
  input.telemetry.recordUsageOnSpan(input.span, { ...usage, fluxConsumed: feeFlux })
  input.telemetry.endSpan(input.span)
  input.telemetry.recordMetrics({ ...usage, costUsd: price.costReceipt.usage.costUsd, model: input.requestModel, status: input.response.status, type: 'chat', provider: input.routeCtxProvider, durationMs: input.durationMs, fluxConsumed: feeFlux })

  input.logger.withFields({
    requestId: input.requestId,
    userId: input.userId,
    model: input.requestModel,
    status: input.response.status,
    durationMs: input.durationMs,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    fluxConsumed: feeFlux,
    stream: false,
  }).log('chat completion delivered')

  return Response.json(responseBody)
}
