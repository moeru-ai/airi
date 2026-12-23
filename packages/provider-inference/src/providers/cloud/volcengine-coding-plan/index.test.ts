import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerVolcengineCodingPlan as definition } from './index'

const config = { apiKey: 'test-key', baseUrl: 'https://example.com/api/coding/v3' }

async function loadCatalog(apiKey = config.apiKey) {
  const settings = { ...config, apiKey }
  const provider = await definition.createProvider(settings)
  const methods = definition.extraMethods!
  if (methods.listModelCatalog)
    return (await methods.listModelCatalog(settings, provider)).models
  return methods.listModels!(settings, provider)
}

describe('model catalog for Volcengine Coding Plan', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // https://github.com/moeru-ai/airi/issues/2138
  // ROOT CAUSE:
  //
  // The picker used the built-in list alone, so new models stayed hidden until the next release.
  // It now appends new endpoint IDs and keeps the built-in list available offline.
  it('lists new endpoint models once and preserves built-in metadata (Issue #2138)', async () => {
    const fetchModels = vi.fn(async () => Response.json({ data: [
      { id: 'ark-code-latest' },
      { id: 'doubao-seed-2.1-turbo', context_length: 1 },
      { id: 'new-model', context_length: 128000 },
      { id: 'volcengine-coding-plan/new-model' },
      { id: '  ' },
    ] }))
    vi.stubGlobal('fetch', fetchModels)

    const models = await loadCatalog()
    expect(fetchModels).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: `${config.baseUrl}/models`,
      method: 'GET',
      signal: expect.any(AbortSignal),
    }))
    expect(models[0].id).toBe('volcengine-coding-plan/ark-code-latest')
    expect(models.filter(model => model.id === 'volcengine-coding-plan/doubao-seed-2.1-turbo')).toMatchObject([{ contextLength: 256000 }])
    expect(models.filter(model => model.id.endsWith('/new-model'))).toMatchObject([{
      id: 'volcengine-coding-plan/new-model',
      provider: 'volcengine-coding-plan',
      contextLength: 128000,
    }])
    expect(models.some(model => !model.id.split('/').at(-1)?.trim())).toBe(false)
  })

  it('keeps the offline catalog without credentials or when discovery fails', async () => {
    const fetchModels = vi.fn()
      .mockRejectedValueOnce(new DOMException('Timeout', 'TimeoutError'))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 42 }] }))
    vi.stubGlobal('fetch', fetchModels)
    const offline = await loadCatalog(' ')
    expect(fetchModels).not.toHaveBeenCalled()
    expect(offline.length).toBeGreaterThan(0)
    expect(await loadCatalog()).toEqual(offline)
    expect(await loadCatalog()).toEqual(offline)
    expect(fetchModels).toHaveBeenCalledTimes(2)
  })
})
