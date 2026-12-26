import type { ModelCatalog } from '@xsai/model'
import type { InferOutput } from 'valibot'

import type { ModelInfo } from './types'

import { listModels } from '@xsai/model'
import { sendRequest } from '@xsai/shared'
import { array, boolean, fallback, number, object, optional, parse, string } from 'valibot'

// A gateway can send `null` or another type for a descriptive field. Drop that field and keep the model.
const discoveredModelSchema = object({
  id: string(),
  inputModalities: fallback(optional(array(string())), undefined),
  architecture: fallback(optional(object({ input_modalities: optional(array(string())) })), undefined),
  reasoning: fallback(optional(object({ mandatory: optional(boolean()) })), undefined),
  name: fallback(optional(string()), undefined),
  display_name: fallback(optional(string()), undefined),
  description: fallback(optional(string()), undefined),
  context_length: fallback(optional(number()), undefined),
  contextLength: fallback(optional(number()), undefined),
  deprecated: fallback(optional(boolean()), undefined),
})

/** One model from an OpenAI-compatible `/models` response. */
export type DiscoveredModel = InferOutput<typeof discoveredModelSchema>

export interface ListModelCatalogConfig {
  apiKey?: string
  baseURL: string | URL
  catalog?: ModelCatalog
  signal?: AbortSignal
  headers?: Record<string, string>
}

function parseModel(value: unknown): DiscoveredModel {
  return parse(discoveredModelSchema, value)
}

/**
 * Lists the models of a catalog with the fields of the `/models` response.
 *
 * `@xsai/model` keeps only `id` at the top level of an entry. It moves the other fields, for example
 * `name` and `context_length`, into `providerMetadata.models`. This function puts them back.
 *
 * @example
 * await listDiscoveredModels(models({ baseURL: 'https://example.com/v1/' }))
 * // => [{ id: 'model-a', name: 'Model A', context_length: 128000 }]
 */
export async function listDiscoveredModels(catalog: ModelCatalog): Promise<DiscoveredModel[]> {
  const entries = await listModels(catalog)
  return entries.map(entry => parseModel({ ...entry.providerMetadata?.models, id: entry.id }))
}

async function readEndpointModels(config: ListModelCatalogConfig): Promise<DiscoveredModel[]> {
  // A supplied catalog owns its credentials and transport.
  if (config.catalog)
    return listDiscoveredModels(config.catalog)

  const response = await sendRequest({ method: 'GET', path: 'models', signal: config.signal }, {
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    headers: config.headers,
  })
  const payload = await response.json() as { data?: unknown[] }
  return Array.isArray(payload.data) ? payload.data.map(parseModel) : []
}

/** Keep the endpoint's model IDs intact for exact snapshot matches and provider-specific prefixes. */
export async function discoverEndpointModels(config: ListModelCatalogConfig, providerId: string): Promise<ModelInfo[]> {
  const discovered = await readEndpointModels(config)
  return discovered.map((model) => {
    return {
      id: model.id,
      inputModalities: model.inputModalities ?? model.architecture?.input_modalities,
      name: model.name ?? model.display_name ?? model.id,
      provider: providerId,
      description: model.description,
      contextLength: model.contextLength ?? model.context_length,
      deprecated: model.deprecated,
      reasoning: model.reasoning,
    }
  })
}
