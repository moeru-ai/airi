import type { InferOutput } from 'valibot'

import type { RequestObservation } from '../../../../../services/domain/generation-observation'
import type { UsageInfo } from '../../../../../services/domain/generation-usage'
import type { GatewayCallback } from '../../gateway'
import type { V1RouteDeps } from '../../types'

import { useLogger } from '@guiiai/logg'
import { errorMessageFrom } from '@moeru/std'
import { ApiError, createBadGatewayError } from '@proj-airi/backend-shared/http'
import { EventSourceParserStream } from '@xsai/shared-stream'
import { array, integer, looseObject, minValue, nullable, number, optional, picklist, pipe, regex, safeParse, string, unknown } from 'valibot'

import { extractUsageFromBody } from '../../../../../services/domain/generation-usage'
import { captureErrorMessage, captureErrorResponse, captureRequestContent, captureResponseText, createResponseContentCapture } from '../../../../../services/domain/request-content'
import { nanoid } from '../../../../../utils/id'
import { buildSafeErrorResponseHeaders } from '../../http/response'
import { createOpenAiRouteBilling } from '../../middlewares/billing'
import { createRouteTelemetry, newRouteContext } from '../../middlewares/telemetry'
import { resolveModelAliasPlan, routeModelAliasCandidates } from '../../model-routing'
import { createUserConcurrencyGuard } from '../../user-concurrency'

const tokens = pipe(number(), integer(), minValue(0))
const responseSchema = looseObject({
  id: string(),
  status: picklist(['completed', 'failed', 'incomplete', 'in_progress', 'queued', 'cancelled']),
  output: array(unknown()),
  usage: optional(nullable(looseObject({ input_tokens: tokens, output_tokens: tokens, total_tokens: tokens }))),
})
const eventSchema = looseObject({
  type: pipe(string(), regex(/^[^\r\n]+$/, 'Responses event types cannot contain line breaks')),
  response: optional(unknown()),
  output_index: optional(pipe(number(), integer(), minValue(0))),
  item: optional(unknown()),
  sequence_number: optional(pipe(number(), integer(), minValue(0))),
})
const completedOutputItemSchema = looseObject({ status: picklist(['completed']) })

interface OpenRouterStreamState {
  response?: InferOutput<typeof responseSchema>
  outputIndexes: Set<number>
  completedOutput: Map<number, unknown>
  sequenceNumber?: number
  invalid: boolean
  reportedEventNameMismatch: boolean
}

function observeOpenRouterEvent(state: OpenRouterStreamState, event: InferOutput<typeof eventSchema>) {
  if (event.sequence_number !== undefined) {
    if (state.sequenceNumber !== undefined && event.sequence_number <= state.sequenceNumber)
      state.invalid = true
    state.sequenceNumber = event.sequence_number
  }

  if (event.type === 'response.created' || event.type === 'response.in_progress') {
    const response = safeParse(responseSchema, event.response)
    if (response.success)
      state.response = response.output
    else
      state.invalid = true
    return
  }

  if (event.type === 'response.output_item.added') {
    if (event.output_index === undefined || state.outputIndexes.has(event.output_index)) {
      state.invalid = true
      return
    }
    state.outputIndexes.add(event.output_index)
    return
  }

  if (event.type !== 'response.output_item.done')
    return

  const item = safeParse(completedOutputItemSchema, event.item)
  if (event.output_index === undefined || !state.outputIndexes.has(event.output_index) || state.completedOutput.has(event.output_index) || !item.success) {
    state.invalid = true
    return
  }
  state.completedOutput.set(event.output_index, item.output)
}

function recoverOpenRouterCompletion(state: OpenRouterStreamState) {
  if (state.invalid || !state.response || state.outputIndexes.size === 0 || state.outputIndexes.size !== state.completedOutput.size)
    return

  const completedOutput = [...state.completedOutput.entries()].sort(([left], [right]) => left - right)
  if (completedOutput.some(([outputIndex], position) => outputIndex !== position))
    return
  const output = completedOutput.map(([, item]) => item)
  const response = safeParse(responseSchema, { ...state.response, status: 'completed', output })
  if (!response.success)
    return

  return {
    response: response.output,
    sequenceNumber: state.sequenceNumber === undefined ? undefined : state.sequenceNumber + 1,
  }
}

/**
 * Forwards stateless Responses requests and settles a completed result once.
 * The request owns the upstream reader and stops it on cancellation or terminal output.
 * SSE EOF, failed results, and incomplete results never authorize a Flux debit.
 */
export function responsesCreate(deps: V1RouteDeps): GatewayCallback<'responses.create'> {
  const billing = createOpenAiRouteBilling(deps)
  const telemetry = createRouteTelemetry(deps)
  const concurrency = createUserConcurrencyGuard(deps.redis, {
    onRejected: () => {
      deps.gatewayMetrics?.securityBlocked.add(1, { reason: 'concurrency_limit', protocol: 'responses' })
    },
  })
  const logger = useLogger('v1-responses').useGlobalConfig()

  return async ({ input }) => {
    const requestId = nanoid()
    const policy = await billing.authorizeChat(input.userId)
    const releaseSlot = await concurrency.acquire(input.userId)
    let handoffToStream = false
    try {
      let model = input.policy.model
      const { requiresWebSearch } = input.policy
      const alias = await resolveModelAliasPlan(deps, model, { protocol: 'responses', requiresWebSearch })
      const startedAt = Date.now()
      await deps.requestLogService.beginRequest({ userId: input.userId, requestId, model, requestedModel: input.policy.model, protocol: 'responses', stream: input.policy.stream, sessionId: input.sessionId, interactionId: input.roundId, dimensions: { appSurface: input.appSurface }, status: 0, durationMs: 0, prompt: captureRequestContent(input.body) })
      const attempts = deps.requestLogService.observeAttempts(input.userId, requestId)
      let routeCtx = newRouteContext()
      const span = telemetry.startGenerationSpan({ model, stream: input.policy.stream, operation: 'responses' })
      let upstream: Response
      try {
        const routed = await telemetry.runWithSpan(span, () => routeModelAliasCandidates({
          deps,
          body: input.body,
          modelIds: alias.modelIds,
          routeCtx,
          protocol: 'responses',
          requiresWebSearch,
          abortSignal: input.abortSignal,
          attempts,
          authorizeDispatch: route => billing.authorizeDispatch(policy, route),
        }))
        upstream = routed.response
        routeCtx = routed.routeCtx
        model = routed.modelId
      }
      catch (error) {
        let status = 502
        if (input.abortSignal?.aborted)
          status = 499
        else if (error instanceof ApiError)
          status = error.statusCode
        telemetry.failSpan(span, 'Responses routing failed')
        const durationMs = Date.now() - startedAt
        telemetry.recordMetrics({ model, status, type: 'responses', provider: routeCtx.provider, durationMs, fluxConsumed: 0 })
        telemetry.recordRequestLog({ userId: input.userId, requestId, model, requestedModel: input.policy.model, protocol: 'responses', stream: input.policy.stream, sessionId: input.sessionId, gateway: routeCtx.provider, upstreamModel: routeCtx.upstreamModel, status, durationMs, errorBody: captureErrorMessage(error) })
        throw error
      }

      // One request has one terminal outcome. A delivered terminal frame owns settlement;
      // cancellation before delivery and unexpected EOF own the failure path.
      let terminal = false
      let lastUsage: UsageInfo = {}
      let timeToFirstTokenMs: number | undefined
      let deliveredOutputChars = 0
      const content = createResponseContentCapture()
      const observation: RequestObservation = {
        startedAt: new Date(startedAt),
        attemptId: routeCtx.attemptId,
        status: upstream.status,
        durationMs: Date.now() - startedAt,
        protocol: 'responses',
        stream: input.policy.stream,
        requestedModel: input.policy.model,
        sessionId: input.sessionId,
        gateway: routeCtx.provider,
        upstreamModel: routeCtx.upstreamModel,
        routing: { triedUpstreams: routeCtx.triedUpstreams, triedKeys: routeCtx.triedKeys, lastStatus: routeCtx.lastStatus ?? undefined },
      }
      async function fail(status: number, message: string, receivedTerminal = false) {
        if (terminal)
          return
        terminal = true
        observation.errorBody ??= captureRequestContent({ message })
        if (input.policy.stream && upstream.ok)
          observation.completion = content.snapshot(receivedTerminal)
        const durationMs = Date.now() - startedAt
        let cancelledFeeFlux = 0
        if (status === 499 && input.policy.stream && upstream.ok && deliveredOutputChars > 0) {
          try {
            const cancelledPrice = billing.priceCancelledStreamUsage({
              inputTextChars: input.inputTextChars ?? 0,
              outputChars: deliveredOutputChars,
              generationId: lastUsage.generationId,
              requestId,
            }, policy, routeCtx.provider)
            cancelledFeeFlux = await billing.settleChat({
              ...lastUsage,
              ...cancelledPrice,
              userId: input.userId,
              requestId,
              model,
              stage: 'streaming',
              logger,
            })
            telemetry.recordUsageOnSpan(span, { ...lastUsage, fluxConsumed: cancelledFeeFlux })
          }
          catch (err) {
            logger.withError(err).withFields({ userId: input.userId, requestId }).warn('Failed to settle cancelled Responses stream estimate')
          }
        }
        telemetry.failSpan(span, message)
        telemetry.recordMetrics({ model, status, type: 'responses', provider: routeCtx.provider, durationMs, fluxConsumed: cancelledFeeFlux })
        telemetry.recordRequestLog({ ...observation, ...lastUsage, timeToFirstTokenMs, userId: input.userId, requestId, model, status, durationMs })
      }

      async function complete(response: InferOutput<typeof responseSchema>) {
        if (terminal)
          return
        if (response.status !== 'completed') {
          observation.errorBody = captureRequestContent(response)
          await fail(502, `Responses request ${response.status}`, true)
          return
        }
        terminal = true
        if (input.policy.stream)
          observation.completion = content.snapshot(true)
        const usage = { ...lastUsage, ...Object.fromEntries(Object.entries(extractUsageFromBody(response, 'responses')).filter(([, value]) => value != null)) }
        const durationMs = Date.now() - startedAt
        const price = billing.priceChatUsage(usage, policy, routeCtx.provider)
        const amount = price.amount
        const stage = input.policy.stream ? 'streaming' : 'non_streaming'
        let feeFlux = 0
        try {
          feeFlux = await billing.settleChat({ ...usage, ...price, userId: input.userId, requestId, model, stage, logger })
        }
        catch (error) {
          // Generation has completed. A debit failure is revenue telemetry, not a new provider attempt.
          billing.recordChatDebitFailure({ amount, model, stage })
          logger.withFields({ requestId }).withError(error).error('Responses debit failed')
        }
        telemetry.recordUsageOnSpan(span, { ...usage, fluxConsumed: feeFlux })
        telemetry.endSpan(span)
        telemetry.recordMetrics({ ...usage, costUsd: price.costReceipt.usage.costUsd, model, status: upstream.status, type: 'responses', provider: routeCtx.provider, durationMs, fluxConsumed: feeFlux })
        telemetry.recordRequestLog({ ...observation, ...usage, timeToFirstTokenMs, userId: input.userId, requestId, model, status: upstream.status, durationMs })
      }

      telemetry.setHttpStatus(span, upstream.status)
      if (!upstream.ok) {
        observation.errorBody = routeCtx.errorBody ?? await captureErrorResponse(upstream.clone())
        await fail(upstream.status, `Responses upstream returned ${upstream.status}`)
        return new Response(upstream.body, { status: upstream.status, headers: buildSafeErrorResponseHeaders(upstream) })
      }
      if (!upstream.body) {
        await fail(502, 'Responses upstream returned no body')
        throw createBadGatewayError('Responses upstream returned no body')
      }

      if (!input.policy.stream) {
        let responseText: string | undefined
        try {
          // Abort the body pipe too: the router's header timeout no longer owns this stream.
          const body = upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: input.abortSignal })
          responseText = await new Response(body).text()
          const value: unknown = JSON.parse(responseText)
          observation.completion = captureRequestContent(value)
          lastUsage = extractUsageFromBody(value, 'responses')
          const parsed = safeParse(responseSchema, value)
          if (!parsed.success)
            throw createBadGatewayError('Invalid Responses JSON response')
          input.abortSignal?.throwIfAborted()
          await complete(parsed.output)
          return Response.json(value, { status: upstream.status, headers: { 'Cache-Control': 'no-store' } })
        }
        catch (error) {
          observation.errorBody = responseText === undefined ? captureErrorMessage(error) : captureResponseText(responseText)
          const status = input.abortSignal?.aborted ? 499 : 502
          telemetry.setHttpStatus(span, status)
          await fail(status, 'Responses JSON body failed')
          if (input.abortSignal?.aborted)
            throw error
          throw createBadGatewayError('Invalid Responses JSON response')
        }
      }

      const reader = upstream.body.pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream({ onError: 'terminate' }))
        .getReader()
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
      const writer = writable.getWriter()
      const encoder = new TextEncoder()
      // OpenRouter sometimes omits the terminal event after completing every output
      // item. Track its item lifecycle so EOF can be recovered without accepting a
      // partial stream or weakening validation for other providers.
      const openRouterStream: OpenRouterStreamState | undefined = routeCtx.provider === 'openrouter.ai'
        ? { outputIndexes: new Set(), completedOutput: new Map(), invalid: false, reportedEventNameMismatch: false }
        : undefined
      let cancelled = false
      let firstOutputDelta = true
      const cancel = () => {
        cancelled = true
        void reader.cancel().catch(error => logger.withError(error).warn('Failed to cancel Responses reader'))
        void writer.abort(new Error('Responses downstream cancelled')).catch(error => logger.withError(error).warn('Failed to abort Responses writer'))
      }
      input.abortSignal?.addEventListener('abort', cancel, { once: true })
      if (input.abortSignal?.aborted)
        cancel()
      // Downstream cancellation can happen while upstream read() is idle.
      void writer.closed.catch(cancel)
      handoffToStream = true
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (cancelled || input.abortSignal?.aborted)
              throw new Error('Responses downstream cancelled')
            if (done) {
              const recovered = openRouterStream && recoverOpenRouterCompletion(openRouterStream)
              if (recovered) {
                const event = {
                  type: 'response.completed',
                  response: recovered.response,
                  ...(recovered.sequenceNumber === undefined ? {} : { sequence_number: recovered.sequenceNumber }),
                }
                await writer.write(encoder.encode(`event: response.completed\ndata: ${JSON.stringify(event)}\n\n`))
                logger.withFields({ requestId, provider: routeCtx.provider }).warn('Recovered OpenRouter Responses stream without a terminal event')
                await complete(recovered.response)
                break
              }
              throw new Error('Responses stream ended before a terminal event')
            }
            content.append(value.data)
            const event = safeParse(eventSchema, JSON.parse(value.data))
            if (!event.success)
              throw new Error('Invalid Responses SSE event')
            const type = event.output.type
            if (event.output.response !== undefined) {
              const usage = extractUsageFromBody(event.output.response, 'responses')
              if (lastUsage.generationId && usage.generationId && lastUsage.generationId !== usage.generationId)
                throw new Error('Responses generation ID changed during the stream')
              lastUsage = { ...lastUsage, ...Object.fromEntries(Object.entries(usage).filter(([, value]) => value != null)) }
            }
            if (openRouterStream)
              observeOpenRouterEvent(openRouterStream, event.output)
            if (firstOutputDelta && type.endsWith('.delta')) {
              firstOutputDelta = false
              timeToFirstTokenMs = Date.now() - startedAt
              telemetry.recordFirstToken({ model, provider: routeCtx.provider, startedAt, firstChunkAt: Date.now(), operation: 'responses' })
            }
            const terminalEvent = ['response.completed', 'response.failed', 'response.incomplete'].includes(type)
            const eventNameMismatch = terminalEvent ? value.event !== type : value.event !== undefined && value.event !== type
            if (eventNameMismatch && !openRouterStream)
              throw new Error('Responses SSE event name does not match its payload type')
            if (eventNameMismatch && openRouterStream && !openRouterStream.reportedEventNameMismatch) {
              openRouterStream.reportedEventNameMismatch = true
              logger.withFields({ requestId, provider: routeCtx.provider, eventName: value.event ?? 'missing', payloadType: type }).warn('Normalized OpenRouter Responses SSE event name')
            }
            const eventName = eventNameMismatch ? type : value.event
            const response = terminalEvent ? safeParse(responseSchema, event.output.response) : undefined
            if (response && (!response.success || type !== `response.${response.output.status}`))
              throw new Error('Invalid Responses terminal event')
            // Preserve provider data and IDs. OpenRouter event-name mismatches use the payload type.
            const frame = `${eventName ? `event: ${eventName}\n` : ''}${value.id ? `id: ${value.id}\n` : ''}data: ${value.data.replaceAll('\n', '\ndata: ')}\n\n`
            await writer.write(encoder.encode(frame))
            if (type.endsWith('.delta') && typeof event.output.delta === 'string')
              deliveredOutputChars += event.output.delta.length
            if (response?.success) {
              // A successful write makes the terminal result observable to the client.
              // A later cancellation cannot replace that result or suppress settlement.
              await reader.cancel().catch(error => logger.withError(error).warn('Failed to close terminal Responses reader'))
              await complete(response.output)
              break
            }
            if (type === 'error') {
              observation.errorBody = captureResponseText(value.data)
              await fail(502, 'Responses stream error', true)
              break
            }
            if (cancelled || input.abortSignal?.aborted)
              throw new Error('Responses downstream cancelled')
          }
          await writer.close()
        }
        catch (error) {
          observation.errorBody ??= captureErrorMessage(error)
          await fail(cancelled || input.abortSignal?.aborted ? 499 : 502, 'Responses stream interrupted')
          await writer.abort(error).catch(abortError => logger.withError(abortError).warn('Failed to abort Responses writer'))
          logger.withFields({ requestId, reason: errorMessageFrom(error) }).warn('Responses stream interrupted')
        }
        finally {
          input.abortSignal?.removeEventListener('abort', cancel)
          await reader.cancel().catch(error => logger.withError(error).warn('Failed to close Responses reader'))
          reader.releaseLock()
          writer.releaseLock()
          await releaseSlot()
        }
      })()
      return new Response(readable, { status: upstream.status, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
    }
    finally {
      if (!handoffToStream)
        await releaseSlot()
    }
  }
}
