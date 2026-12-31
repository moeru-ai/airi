import type { Provider } from '@xsai-ext/providers/core'
import type { ModelCatalog } from '@xsai/model'
import type { InferOutput } from 'valibot'

import type { ModelInfo, ProviderModelCatalog } from './types'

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
  return entries.map(entry => parse(discoveredModelSchema, { ...entry.providerMetadata?.models, id: entry.id }))
}

function normalizeInputModalities(modalities?: readonly string[]): string[] | undefined {
  if (!modalities?.length)
    return undefined
  const normalized = new Set<string>()
  for (const modality of modalities) {
    if (modality === 'text')
      normalized.add('text')
    else if (modality === 'image' || modality.startsWith('image/'))
      normalized.add('image')
    else if (modality === 'audio' || modality.startsWith('audio/'))
      normalized.add('audio')
    else if (modality === 'video' || modality.startsWith('video/'))
      normalized.add('video')
    else if (modality === 'file' || modality === 'application/pdf')
      normalized.add('file')
    else
      normalized.add(modality)
  }
  return [...normalized]
}

/** A provider snapshot from `@xsai-ext/providers-data`, and the base URL that serves its models. */
export interface CatalogRoute {
  provider: Provider
  baseURL: string
}

function sameEndpoint(baseURL: string | URL, official: string) {
  if (!URL.canParse(baseURL))
    return false
  const endpoint = new URL(baseURL)
  const route = new URL(official)
  return endpoint.origin === route.origin && endpoint.pathname.replace(/\/$/, '') === route.pathname.replace(/\/$/, '')
}

/**
 * Adds the snapshot details of each model by its exact ID: the name, the limits, the input media, and the abilities.
 * The chat reads the input media to decide whether the model gets an image itself.
 *
 * The snapshot describes one endpoint. The models of another `baseURL` stay as they are.
 */
export function withCatalogDetails(models: ModelInfo[], baseURL: string | URL, route: CatalogRoute): ModelInfo[] {
  if (!sameEndpoint(baseURL, route.baseURL))
    return models

  return models.map((model) => {
    const details = route.provider.models[model.id]
    if (!details)
      return model
    const inputModalities = normalizeInputModalities(details.modalities?.input)
    return {
      ...model,
      name: details.name ?? model.name,
      contextLength: details.limit?.context ?? model.contextLength,
      deprecated: details.status === 'deprecated' ? true : model.deprecated,
      inputModalities: inputModalities ?? model.inputModalities,
      metadata: {
        abilities: {
          functionCall: details.capabilities?.tools?.supported,
          reasoning: details.capabilities?.reasoning?.supported,
          vision: inputModalities?.includes('image'),
        },
        maxOutput: details.limit?.output,
      },
    }
  })
}

export interface ListModelCatalogConfig {
  apiKey?: string
  baseURL: string | URL
  catalog?: ModelCatalog
  headers?: Record<string, string>
}

/**
 * Lists endpoint models, then adds exact-ID metadata from an `@xsai-ext/providers-data` snapshot.
 * Custom endpoints receive no metadata from another route. Credentials only go to the configured endpoint.
 * Catalog enrichment does not select protocols or hosted tools. No second catalog request is made.
 */
export async function listModelCatalog(
  config: ListModelCatalogConfig,
  route: CatalogRoute & { providerId: string },
): Promise<ProviderModelCatalog> {
  let discovered: DiscoveredModel[]
  if (config.catalog) {
    discovered = await listDiscoveredModels(config.catalog)
  }
  else {
    const response = await sendRequest({ method: 'GET', path: 'models' }, {
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      headers: config.headers,
    })
    const payload = await response.json() as { data?: unknown[] }
    discovered = Array.isArray(payload.data) ? payload.data.map(value => parse(discoveredModelSchema, value)) : []
  }
  const items: ModelInfo[] = discovered.map((model) => {
    return {
      id: model.id,
      inputModalities: model.inputModalities ?? model.architecture?.input_modalities,
      name: model.name ?? model.display_name ?? model.id,
      provider: route.providerId,
      description: model.description,
      contextLength: model.contextLength ?? model.context_length,
      deprecated: model.deprecated,
      reasoning: model.reasoning,
    }
  })
  return { models: withCatalogDetails(items, config.baseURL, route) }
}
