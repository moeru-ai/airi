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

  it('keeps validation offline and appends only new IDs after the localized built-ins', async () => {
    const fetchModels = vi.fn<typeof fetch>(async () => Response.json({ data: [
      { id: 'volcengine-coding-plan/doubao-seed-2.0-pro', deprecated: false, description: 'Remote' },
      { id: ' volcengine-coding-plan/ fresh ' },
      { id: 'fresh', name: 'Duplicate' },
      { id: 'volcengine-coding-plan/ ' },
      { id: 'other', display_name: 'Other model' },
    ] }))
    vi.stubGlobal('fetch', fetchModels)
    const settings = { apiKey: ' test-key ', baseUrl: '' }
    const provider = await definition.createProvider(settings)
    const context = { t: (key: string) => key }
    const methods = definition.extraMethods!
    const builtIns = await methods.listModels!(settings, provider, context)
    expect(fetchModels).not.toHaveBeenCalled()

    const { models } = await methods.listModelCatalog!(settings, provider, context)
    expect(fetchModels).toHaveBeenCalledTimes(1)
    const request = fetchModels.mock.calls[0][0] as Request
    expect(request.url).toBe('https://ark.cn-beijing.volces.com/api/coding/v3/models')
    expect(request.headers.get('authorization')).toBe('Bearer test-key')
    expect(models.slice(0, builtIns.length)).toEqual(builtIns)
    expect(models.slice(builtIns.length)).toMatchObject([
      { id: 'volcengine-coding-plan/fresh', name: 'fresh' },
      { id: 'volcengine-coding-plan/other', name: 'Other model' },
    ])
  })

  it.each([
    ['timeout', async () => { throw new DOMException('Timeout', 'TimeoutError') }],
    ['network error', async () => { throw new TypeError('Offline') }],
    ['missing data envelope', async () => Response.json([{ id: 'unexpected' }])],
    ['invalid ID', async () => Response.json({ data: [{ id: 'partial' }, { id: 42 }] })],
  ] as const)('keeps the offline catalog without credentials or on %s', async (_, respond) => {
    const fetchModels = vi.fn(respond)
    vi.stubGlobal('fetch', fetchModels)
    const offline = await loadCatalog(' ')
    expect(fetchModels).not.toHaveBeenCalled()
    expect(offline.length).toBeGreaterThan(0)
    expect(await loadCatalog()).toEqual(offline)
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })
})
