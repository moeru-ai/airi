import type { ChatProvider, ModelProvider, ProviderTranslator } from '../../../types'

import { listModels } from '@xsai/model'
import { generateText } from '@xsai/text'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { providerAnthropicCompatible } from '.'

const baseUrl = 'https://proxy.example.com/v1/'

async function createProvider() {
  return await providerAnthropicCompatible.createProvider({ apiKey: 'sk-test', baseUrl }) as ChatProvider & ModelProvider
}

function stubFetch(response: () => Response) {
  const requests: Request[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init))
    return response()
  }))
  return requests
}

describe('providerAnthropicCompatible', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends chats of a model outside the Claude catalog to the Messages API of the base URL', async () => {
    const requests = stubFetch(() => new Response('{"type":"error","error":{"type":"api_error","message":"stop"}}', { status: 400 }))
    const provider = await createProvider()
    const generation = provider.chat('proxy-model')

    expect(generation.protocol).toBe('messages')
    await expect(generateText(generation.model, { input: 'ping' })).rejects.toThrow()

    const [request] = requests
    expect(request.url).toBe(`${baseUrl}messages`)
    expect(request.headers.get('x-api-key')).toBe('sk-test')
    const body = await request.json() as { max_tokens?: number, model: string }
    expect(body.model).toBe('proxy-model')
    expect(body.max_tokens).toBeGreaterThan(0)
  })

  it('validates a keyless endpoint by its base URL', async () => {
    const config = { baseUrl }

    expect(await providerAnthropicCompatible.validationRequiredWhen?.(config)).toBe(true)
    const translate: ProviderTranslator = key => key
    const configCheck = await providerAnthropicCompatible.validators?.validateConfig?.[0]({ t: translate })
    const result = await configCheck?.validator(config, { t: translate })
    expect(result?.valid).toBe(true)
  })

  it('lists the models of the endpoint with the Anthropic headers', async () => {
    const requests = stubFetch(() => Response.json({ data: [{ id: 'proxy-model', type: 'model' }], has_more: false }))
    const provider = await createProvider()

    const models = await listModels(provider.model())

    expect(models.map(model => model.id)).toEqual(['proxy-model'])
    const [request] = requests
    expect(request.url).toBe(`${baseUrl}models`)
    expect(request.headers.get('x-api-key')).toBe('sk-test')
    expect(request.headers.get('anthropic-version')).toBe('2023-06-01')
  })
})
