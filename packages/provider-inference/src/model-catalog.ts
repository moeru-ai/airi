import type { Provider } from '@xsai-ext/providers/core'
import type { ModelCatalog } from '@xsai/model'

import type { ModelInfo, ProviderModelCatalog } from './types'

import { listModels } from '@xsai/model'
import { sendRequest } from '@xsai/shared'
import { array, boolean, number, object, optional, parse, string } from 'valibot'

const discoveredModelSchema = object({
  id: string(),
  inputModalities: optional(array(string())),
  architecture: optional(object({ input_modalities: optional(array(string())) })),
  reasoning: optional(object({ mandatory: optional(boolean()) })),
  name: optional(string()),
  display_name: optional(string()),
  description: optional(string()),
  context_length: optional(number()),
  contextLength: optional(number()),
  deprecated: optional(boolean()),
})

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
  route: { provider: Provider, providerId: string, baseURL: string },
): Promise<ProviderModelCatalog> {
  let discovered: unknown[]
  if (config.catalog) {
    discovered = await listModels(config.catalog)
  }
  else {
    const response = await sendRequest({ method: 'GET', path: 'models' }, {
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      headers: config.headers,
    })
    const payload = await response.json() as { data?: unknown[] }
    discovered = Array.isArray(payload.data) ? payload.data : []
  }
  const items: ModelInfo[] = discovered.map((value) => {
    const model = parse(discoveredModelSchema, value)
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
  const endpoint = new URL(config.baseURL)
  const official = new URL(route.baseURL)
  if (endpoint.origin !== official.origin || endpoint.pathname.replace(/\/$/, '') !== official.pathname.replace(/\/$/, ''))
    return { models: items }

  return {
    models: items.map((model) => {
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
    }),
  }
}
