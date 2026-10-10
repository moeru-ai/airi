import type { GenerationRequest } from '@proj-airi/provider-inference'

import type { StreamOptions } from '../types/llm'

import * as v from 'valibot'

/** Settings for one model request. */
export type ResolvedStep = Awaited<ReturnType<NonNullable<StreamOptions['resolveStep']>>>

/** Builds a compatibility-cache key from the same configuration used by the request. */
export function modelKey(model: string, { protocol, config }: GenerationRequest): string {
  return `${protocol === 'chat-completions' ? '' : `${protocol}:`}${config.baseURL}-${model}`
}

/** Applies the generation tool policy before capability overrides and learned model compatibility. */
export function supportsTools(model: string, request: GenerationRequest, options?: StreamOptions): boolean {
  if (options?.toolsEnabled === false)
    return false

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

const continuationSourceSchema = v.pipe(v.string(), v.parseJson(), v.looseTuple([v.nullable(v.string()), v.string()]))

/**
 * The provider and the endpoint that {@link createContinuationScope} wrote into a scope. Undefined for a scope of
 * another form, for example in an imported chat.
 */
export function continuationSource(scope: string): { providerId?: string, baseURL: string } | undefined {
  const parsed = v.safeParse(continuationSourceSchema, scope)
  if (!parsed.success)
    return undefined
  const [providerId, baseURL] = parsed.output
  return { providerId: providerId ?? undefined, baseURL }
}
