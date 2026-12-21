import type { GenerationRequest } from '@proj-airi/provider-inference'

import type { StreamOptions } from '../types/llm'

/** Settings for one model request. */
export type ResolvedStep = Awaited<ReturnType<NonNullable<StreamOptions['resolveStep']>>>

/** Builds a compatibility-cache key from the same configuration used by the request. */
export function modelKey(model: string, { protocol, config }: GenerationRequest): string {
  return `${protocol === 'chat-completions' ? '' : `${protocol}:`}${config.baseURL}-${model}`
}

/** Applies a caller override before the learned tool compatibility for this exact model request. */
export function supportsTools(model: string, request: GenerationRequest, options?: StreamOptions): boolean {
  return options?.supportsTools ?? (options?.toolsCompatibility?.get(modelKey(model, request)) !== false)
}

/** Applies a caller override before the learned Chat content compatibility for this exact model request. */
export function supportsContentArray(model: string, request: GenerationRequest, options?: StreamOptions): boolean {
  return options?.supportsContentArray ?? (options?.contentArrayCompatibility?.get(modelKey(model, request)) !== false)
}

/**
 * Native continuation belongs to one provider identity, endpoint, model and conversation.
 * Request credentials and headers do not participate in this persisted scope.
 */
export function createContinuationScope(config: GenerationRequest['config'], options?: StreamOptions) {
  return JSON.stringify([options?.providerId, String(config.baseURL), config.model, options?.requestCorrelation?.conversationId, ...(options?.contextDispatch ? [options.contextDispatch.scope, ...(options.contextDispatch.routeTag ? [options.contextDispatch.routeTag] : [])] : [])])
}

/** The provider that {@link createContinuationScope} wrote into a scope. */
export function continuationProviderId(scope: string): string | undefined {
  const [providerId]: unknown[] = JSON.parse(scope)
  return typeof providerId === 'string' ? providerId : undefined
}
