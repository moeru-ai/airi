import type { ProviderExtraMethods, ProviderInstance, ProviderTranslator } from '../types'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerOpenAI } from '../providers/cloud/openai'
import { ProviderValidationCheck } from '../types'
import { createOpenAICompatibleValidators } from './openai-compatible'

const {
  generateTextMock,
  listModelsMock,
} = vi.hoisted(() => ({
  generateTextMock: vi.fn(),
  listModelsMock: vi.fn(),
}))

vi.mock('@xsai/generate-text', () => ({
  generateText: generateTextMock,
}))

vi.mock('@xsai/model', () => ({
  listModels: listModelsMock,
}))

const mockT = vi.fn((key: string) => key) as ProviderTranslator

async function getProviderValidators(options?: Parameters<typeof createOpenAICompatibleValidators>[0]) {
  const validators = createOpenAICompatibleValidators(options)

  return await Promise.all((validators?.validateProvider || []).map(create => create({ t: mockT })))
}

interface TestConfig { apiKey?: string, baseUrl?: string }

describe('createOpenAICompatibleValidators', () => {
  const config = {
    apiKey: 'test-key',
    baseUrl: 'https://example.com/v1/',
  } satisfies TestConfig
  const provider: ProviderInstance = {
    model: () => ({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
    }),
  } as ProviderInstance
  const providerExtra: ProviderExtraMethods<TestConfig> = {}

  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('connectivity check uses lightweight fetch instead of generateText', async () => {
    const [connectivityValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity],
    })

    const result = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(generateTextMock).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/v1/models',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('connectivity check fails on network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))

    const [connectivityValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity],
    })

    const result = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed')
    expect(generateTextMock).not.toHaveBeenCalled()
  })

  it('connectivity check fails on a server error by default', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 503 }))

    const [connectivityValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity],
    })

    const result = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed: HTTP 503')
  })

  // Many OpenAI-compatible providers answer GET /models with 4xx and still serve chat.
  // The default keeps that answer green, so providers with a stricter contract opt in.
  it('connectivity check passes on a client error by default', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 404 }))

    const [connectivityValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity],
    })

    const result = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
  })

  // https://github.com/moeru-ai/airi/pull/1238 added the models probe to fail an invalid key.
  // A rejected key answers 401 or 403, so the default fails those statuses for every provider.
  it.each([401, 403])('connectivity check fails on a rejected key answer (HTTP %i) by default', async (status) => {
    fetchMock.mockResolvedValue(new Response('{}', { status }))

    const [connectivityValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity],
    })

    const result = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain(`Connectivity check failed: HTTP ${status}`)
  })

  it('connectivity check fails on a client error when the provider opts in', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 401 }))

    const [connectivityValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity],
      connectivityFailureStatus: status => status >= 400,
    })

    const result = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(result.reason).toContain('Connectivity check failed: HTTP 401')
  })

  it('does not probe chat completions with a synthetic fallback model', async () => {
    listModelsMock.mockResolvedValue([])

    const [connectivityValidator, chatValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ChatCompletions],
    })

    const connectivityResult = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })
    const chatResult = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(connectivityResult.valid).toBe(true)
    expect(chatResult.valid).toBe(false)
    expect(chatResult.reason).toContain('No model available for validation.')
    expect(generateTextMock).not.toHaveBeenCalled()
  })

  it('allows providers to skip chat probing when they do not expose model listing', async () => {
    listModelsMock.mockResolvedValue([])

    const [connectivityValidator, chatValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ChatCompletions],
      allowValidationWithoutModel: true,
    })

    const connectivityResult = await connectivityValidator.validator(config, provider, providerExtra, { t: mockT })
    const chatResult = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(connectivityResult.valid).toBe(true)
    expect(chatResult.valid).toBe(true)
    expect(generateTextMock).not.toHaveBeenCalled()
  })

  it('default checks do not include chat_completions', async () => {
    const validators = await getProviderValidators()
    const ids = validators.map(v => v.id)

    expect(ids).toContain('openai-compatible:check-connectivity')
    expect(ids).toContain('openai-compatible:check-model-list')
    expect(ids).not.toContain('openai-compatible:check-chat-completions')
  })

  // https://github.com/moeru-ai/airi/pull/2477#discussion_r4000309839
  // ROOT CAUSE:
  //
  // Responses validation omitted the output limit used by Chat validation.
  // Bound the Responses probe too, so validation cannot request unbounded output.
  it('bounds the output of a Responses validation request (PR #2477)', async () => {
    listModelsMock.mockResolvedValue([{ id: 'test-model' }])
    const requestFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      expect(body.max_output_tokens).toBe(16)
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [] } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const responseProvider: ProviderInstance = { generation: model => ({ protocol: 'responses', webSearch: false, config: { model, baseURL: config.baseUrl, apiKey: config.apiKey, fetch: requestFetch } }) }
    const [validator] = await getProviderValidators({ checks: [ProviderValidationCheck.ChatCompletions] })
    const result = await validator.validator(config, responseProvider, providerExtra, { t: mockT })
    expect(result.valid).toBe(true)
    expect(requestFetch).toHaveBeenCalledTimes(1)
  })

  // https://github.com/moeru-ai/airi/pull/2477#discussion_r4002606333
  it('probes the configured Responses model before a mixed catalog (PR #2477)', async () => {
    // ROOT CAUSE:
    //
    // Catalog order replaced the configured model and could pick a Chat-only model.
    // Preserve the user's selection and apply the existing model normalization afterward.
    listModelsMock.mockResolvedValue([{ id: 'chat-only' }, { id: 'responses-model' }])
    const requestFetch = vi.fn<typeof fetch>(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).model).toBe('responses-model')
      return new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
    const selectedProvider: ProviderInstance = { generation: model => ({ protocol: 'responses', webSearch: false, config: { model, baseURL: config.baseUrl, fetch: requestFetch } }) }
    const [validator] = await getProviderValidators({ checks: [ProviderValidationCheck.ChatCompletions] })
    const result = await validator.validator({ ...config, model: ' responses-model ' }, selectedProvider, providerExtra, { t: mockT })
    expect(result.valid).toBe(true)
    expect(requestFetch).toHaveBeenCalledTimes(1)
    expect(listModelsMock).not.toHaveBeenCalled()
  })

  it('normalizes the selected model id before chat probing', async () => {
    listModelsMock.mockResolvedValue([
      { id: 'byteplus/seed-2-0-pro-260328' },
    ])

    const [, chatValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ChatCompletions],
      normalizeModelId: modelId => modelId.replace(/^byteplus\//, ''),
    })

    const result = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'seed-2-0-pro-260328',
      max_tokens: 16,
    }))
  })

  it('uses a provider-compatible output limit for chat probing', async () => {
    listModelsMock.mockResolvedValue([
      { id: 'meta-llama/test-model' },
    ])

    const [chatValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.ChatCompletions],
    })

    const result = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    // ROOT CAUSE:
    //
    // The chat probe requested one output token. Some providers reject requests
    // with fewer than 16 output tokens.
    //
    // max_tokens: 1
    //
    // The probe now uses the minimum that these providers accept.
    // max_tokens: 16
    expect(result.valid).toBe(true)
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      max_tokens: 16,
    }))
  })

  it('uses max_completion_tokens when the provider requires the newer parameter', async () => {
    listModelsMock.mockResolvedValue([
      { id: 'gpt-5' },
    ])

    const [, chatValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ChatCompletions],
      chatCompletionTokenParameter: 'max_completion_tokens',
    })

    const result = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5',
      max_completion_tokens: 16,
    }))
    expect(generateTextMock.mock.calls[0][0]).not.toHaveProperty('max_tokens')
  })

  it('configures the OpenAI provider validation with max_completion_tokens', async () => {
    listModelsMock.mockResolvedValue([
      { id: 'gpt-5' },
    ])

    const validators = await Promise.all((providerOpenAI.validators?.validateProvider || []).map(create => create({ t: mockT })))
    const chatValidator = validators.find(validator => validator.id === 'openai-compatible:check-chat-completions')

    expect(chatValidator).toBeDefined()
    const result = await chatValidator!.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(generateTextMock).toHaveBeenCalledWith(expect.objectContaining({
      max_completion_tokens: 16,
    }))
    expect(generateTextMock.mock.calls[0][0]).not.toHaveProperty('max_tokens')
  })
})
