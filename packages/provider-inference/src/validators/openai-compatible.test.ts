import type { ProviderExtraMethods, ProviderInstance, ProviderTranslator } from '../types'

import { HttpError } from '@xsai/shared'
import { responses } from '@xsai/text-responses'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { providerOpenAI } from '../providers/cloud/openai'
import { ProviderValidationCheck } from '../types'
import { createOpenAICompatibleValidators } from './openai-compatible'

const {
  chatMock,
  generateTextMock,
  listModelsMock,
} = vi.hoisted(() => ({
  chatMock: vi.fn((opts: Record<string, unknown>) => ({ __chatOpts: opts })),
  generateTextMock: vi.fn(),
  listModelsMock: vi.fn(),
}))

vi.mock('@xsai/text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xsai/text')>()
  return {
    ...actual,
    generateText: (...args: Parameters<typeof actual.generateText>) => {
      const [model] = args
      if (model && typeof model === 'object' && '__chatOpts' in model)
        return generateTextMock(...args)
      return actual.generateText(...args)
    },
  }
})

vi.mock('@xsai/text-chat', () => ({
  chat: chatMock,
}))

vi.mock('@xsai/model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xsai/model')>()
  return {
    ...actual,
    listModels: listModelsMock,
  }
})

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
      list: async () => [],
      retrieve: async ({ id }) => ({ id }),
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

  it('bounds the output of a Responses validation request (PR #2477)', async () => {
    listModelsMock.mockResolvedValue([{ id: 'test-model' }])
    const requestFetch = vi.fn(async (request: Request) => {
      const body = JSON.parse(await request.clone().text())
      expect(body.max_output_tokens).toBe(16)
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [] } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const responseProvider: ProviderInstance = {
      generation: model => ({
        protocol: 'responses',
        webSearch: false,
        model: responses({ model, baseURL: config.baseUrl, apiKey: config.apiKey, fetch: requestFetch }),
        config: { model, baseURL: config.baseUrl, apiKey: config.apiKey },
      }),
    }
    const [validator] = await getProviderValidators({ checks: [ProviderValidationCheck.ChatCompletions] })
    const result = await validator.validator(config, responseProvider, providerExtra, { t: mockT })
    expect(result.valid).toBe(true)
    expect(requestFetch).toHaveBeenCalledTimes(1)
  })

  it('probes the configured Responses model before a mixed catalog (PR #2477)', async () => {
    listModelsMock.mockResolvedValue([{ id: 'chat-only' }, { id: 'responses-model' }])
    const requestFetch = vi.fn(async (request: Request) => {
      expect(JSON.parse(await request.clone().text()).model).toBe('responses-model')
      return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
    const selectedProvider: ProviderInstance = {
      generation: model => ({
        protocol: 'responses',
        webSearch: false,
        model: responses({ model, baseURL: config.baseUrl, fetch: requestFetch }),
        config: { model, baseURL: config.baseUrl },
      }),
    }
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
    expect(chatMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'seed-2-0-pro-260328',
    }))
    expect(generateTextMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maxOutputTokens: 16 }),
    )
  })

  it('uses a provider-compatible output limit for chat probing', async () => {
    listModelsMock.mockResolvedValue([
      { id: 'meta-llama/test-model' },
    ])

    const [chatValidator] = await getProviderValidators({
      checks: [ProviderValidationCheck.ChatCompletions],
    })

    const result = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(generateTextMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maxOutputTokens: 16 }),
    )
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
    expect(chatMock).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-5',
      extraBody: { max_completion_tokens: 16, max_tokens: undefined },
    }))
    expect(generateTextMock.mock.calls[0][1]).not.toHaveProperty('maxOutputTokens')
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
    expect(chatMock).toHaveBeenCalledWith(expect.objectContaining({
      extraBody: { max_completion_tokens: 16, max_tokens: undefined },
    }))
    expect(generateTextMock.mock.calls[0][1]).not.toHaveProperty('maxOutputTokens')
  })

  // ROOT CAUSE:
  //
  // The chat probe accepted every HTTP 400 response as a pass.
  // A wrong model or an invalid request passed validation and failed only when the user sent a message.
  it('fails the chat probe when the provider rejects the request with 400', async () => {
    listModelsMock.mockResolvedValue([{ id: 'unknown-model' }])
    generateTextMock.mockRejectedValue(new HttpError({ body: '{"error":"model not found"}', headers: new Headers(), status: 400 }))

    const [chatValidator] = await getProviderValidators({ checks: [ProviderValidationCheck.ChatCompletions] })
    const result = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(false)
    expect(generateTextMock).toHaveBeenCalledTimes(2)
    expect(generateTextMock.mock.calls[1][1]).not.toHaveProperty('maxOutputTokens')
  })

  it('passes the chat probe when only the output limit is rejected', async () => {
    listModelsMock.mockResolvedValue([{ id: 'test-model' }])
    generateTextMock
      .mockRejectedValueOnce(new HttpError({ body: '{"error":"max_tokens"}', headers: new Headers(), status: 400 }))
      .mockResolvedValueOnce({ text: 'pong' })

    const [chatValidator] = await getProviderValidators({ checks: [ProviderValidationCheck.ChatCompletions] })
    const result = await chatValidator.validator(config, provider, providerExtra, { t: mockT })

    expect(result.valid).toBe(true)
    expect(generateTextMock.mock.calls[0][1]).toMatchObject({ maxOutputTokens: 16 })
    expect(generateTextMock.mock.calls[1][1]).not.toHaveProperty('maxOutputTokens')
  })
})
