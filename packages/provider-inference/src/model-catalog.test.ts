import openaiData from '@xsai-ext/providers-data/openai'
import openrouterData from '@xsai-ext/providers-data/openrouter'

import { models } from '@xsai/model'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { listDiscoveredModels, listModelCatalog } from './model-catalog'
import { createCatalogProvider } from './xsai'

const route = { provider: openaiData, providerId: 'openai', baseURL: 'https://api.openai.com/v1' }
const config = { apiKey: 'test-key', baseURL: route.baseURL }

afterEach(() => vi.unstubAllGlobals())

describe('providers-data catalogs', () => {
  it('uses only the selected route and reads loose model fields consistently', async () => {
    const fetchModels = vi.fn<typeof fetch>(async () => Response.json({ data: [
      { id: 'gpt-4.1', name: null, display_name: 'Custom', context_length: 42, deprecated: 'unknown', architecture: { input_modalities: ['audio'] } },
    ] }))
    vi.stubGlobal('fetch', fetchModels)
    const baseURL = 'https://example.com/gateway/v1'
    const direct = await listModelCatalog({ ...config, baseURL, headers: { 'X-Route': 'direct' } }, route)
    const catalog = models({ baseURL, apiKey: 'catalog-key' })
    const viaCatalog = await listModelCatalog({ ...config, baseURL, catalog, headers: { 'X-Route': 'direct' } }, route)

    expect(viaCatalog).toEqual(direct)
    expect(direct.models).toMatchObject([{
      id: 'gpt-4.1',
      name: 'Custom',
      contextLength: 42,
      inputModalities: ['audio'],
      deprecated: undefined,
    }])
    expect(direct.models[0].metadata).toBeUndefined()
    const requests = fetchModels.mock.calls.map(([input]) => input as Request)
    expect(requests.map(request => request.url)).toEqual([`${baseURL}/models`, `${baseURL}/models`])
    expect(requests.map(request => request.headers.get('authorization'))).toEqual(['Bearer test-key', 'Bearer catalog-key'])
    expect(requests.map(request => request.headers.get('X-Route'))).toEqual(['direct', null])
  })

  it('retains declared audio input without guessing capabilities for other models', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [
      { id: 'audio', architecture: { input_modalities: ['text', 'audio'] } },
      { id: 'unknown' },
    ] })))
    const catalog = await listModelCatalog(config, route)
    expect(catalog.models[0].inputModalities).toEqual(['text', 'audio'])
    expect(catalog.models[1].inputModalities).toBeUndefined()
  })

  it('enriches exact discovered IDs without an additional catalog request', async () => {
    const model = openaiData.models['gpt-4.1']
    if (!model)
      throw new Error('Expected gpt-4.1 in @xsai-ext/providers-data/openai')
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ id: model.id }, { id: 'future-model-alias' }] }))
    vi.stubGlobal('fetch', fetch)
    const catalog = await listModelCatalog(config, route)
    expect(catalog.models.map(item => item.id)).toEqual(['gpt-4.1', 'future-model-alias'])
    expect(catalog.models[0]).toMatchObject({
      name: model.name,
      contextLength: model.limit?.context,
      metadata: {
        abilities: {
          functionCall: model.capabilities?.tools?.supported,
          reasoning: model.capabilities?.reasoning?.supported,
          vision: true,
        },
        maxOutput: model.limit?.output,
      },
    })
    expect(catalog.models[1].metadata).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((fetch.mock.calls[0][0] as Request).url).toBe('https://api.openai.com/v1/models')
    expect(structuredClone(catalog)).toEqual(catalog)
  })

  it('keeps custom endpoint metadata without applying the official catalog', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ id: 'gpt-4.1', name: 'Custom model', context_length: 42 }] })))
    const catalog = await listModelCatalog({ ...config, baseURL: 'https://custom.test/v1' }, route)
    expect(catalog.models[0]).toMatchObject({ name: 'Custom model', contextLength: 42 })
    expect(catalog.models[0].metadata).toBeUndefined()
  })

  it('uses the OpenRouter providers-data catalog with one endpoint discovery request', async () => {
    const model = Object.values(openrouterData.models).find(entry => entry.type === 'chat')
    if (!model)
      throw new Error('Expected OpenRouter chat models in @xsai-ext/providers-data/openrouter')
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ id: model.id }] }))
    vi.stubGlobal('fetch', fetch)
    const catalog = await listModelCatalog({ apiKey: 'test-key', baseURL: 'https://openrouter.ai/api/v1/' }, {
      provider: openrouterData,
      providerId: 'openrouter-ai',
      baseURL: 'https://openrouter.ai/api/v1/',
    })
    expect(catalog.models[0]).toMatchObject({
      name: model.name ?? model.id,
      metadata: {
        abilities: {
          functionCall: model.capabilities?.tools?.supported,
          reasoning: model.capabilities?.reasoning?.supported,
        },
      },
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('listDiscoveredModels', () => {
  it('keeps the /models fields that @xsai/model moves into provider metadata', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async () => Response.json({ object: 'list', data: [
      { id: 'model-a', object: 'model', owned_by: 'example', name: 'Model A', description: 'A test model.', context_length: 128000 },
      { id: 'model-b', object: 'model', name: null, context_length: 'unknown' },
    ] })))

    await expect(listDiscoveredModels(models({ baseURL: 'https://example.com/v1/' }))).resolves.toEqual([
      { id: 'model-a', name: 'Model A', description: 'A test model.', context_length: 128000 },
      { id: 'model-b', name: undefined, context_length: undefined },
    ])
  })
})

describe('createCatalogProvider', () => {
  // ROOT CAUSE:
  //
  // The protocol adapters registered the catalog adapter under `model` instead of `models`.
  // `@xsai-ext/providers` found no catalog adapter and threw
  // "No models protocol adapter registered for provider openai" during API key validation.
  it('lists models of a providers-data catalog', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ id: 'gpt-4.1' }] }))
    vi.stubGlobal('fetch', fetch)
    const entries = await createCatalogProvider(openaiData, { apiKey: 'test-key' }).model().list()
    expect(entries.map(entry => entry.id)).toEqual(['gpt-4.1'])
    expect((fetch.mock.calls[0][0] as Request).url).toBe('https://api.openai.com/v1/models')
  })
})
