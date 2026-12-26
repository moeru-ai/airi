import type { Provider } from '@xsai-ext/providers/core'

import type { ListModelCatalogConfig } from './model-discovery'
import type { ProviderModelCatalog } from './types'

import { discoverEndpointModels } from './model-discovery'

export { listDiscoveredModels } from './model-discovery'
export type { DiscoveredModel, ListModelCatalogConfig } from './model-discovery'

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

/**
 * Lists endpoint models, then adds exact-ID metadata from an `@xsai-ext/providers-data` snapshot.
 * Custom endpoints receive no metadata from another route. Credentials only go to the configured endpoint.
 * Catalog enrichment does not select protocols or hosted tools. No second catalog request is made.
 */
export async function listModelCatalog(
  config: ListModelCatalogConfig,
  route: { provider?: Provider, providerId: string, baseURL: string },
): Promise<ProviderModelCatalog> {
  const items = await discoverEndpointModels(config, route.providerId)
  const endpoint = new URL(config.baseURL)
  const official = new URL(route.baseURL)
  if (endpoint.origin !== official.origin || endpoint.pathname.replace(/\/$/, '') !== official.pathname.replace(/\/$/, ''))
    return { models: items }

  return {
    models: items.map((model) => {
      const details = route.provider?.models[model.id]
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
