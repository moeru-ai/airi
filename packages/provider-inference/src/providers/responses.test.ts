import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { compatibleProtocols, generationProtocolOptions, openAIProtocols } from '../generation'
import { getGenerationProvider, isGenerationProvider, withReasoning } from '../types'
import { providerAnthropic } from './cloud/anthropic'
import { providerOpenAI } from './cloud/openai'
import { providerOpenAICompatible } from './cloud/openai-compatible'
import { providerOpenRouterAI } from './cloud/openrouter-ai'
import { providerXAI } from './cloud/xai'

describe('generation selection', () => {
  it('builds protocol options from the shared protocol registry in provider order', () => {
    expect(generationProtocolOptions(openAIProtocols)).toEqual([
      { label: 'Responses API', value: 'responses' },
      { label: 'Chat Completions', value: 'chat-completions' },
    ])
    expect(generationProtocolOptions(compatibleProtocols)).toEqual([
      { label: 'Chat Completions', value: 'chat-completions' },
      { label: 'Responses API', value: 'responses' },
    ])
  })

  it('defaults OpenAI to Responses with hosted search, without a model-name allowlist', async () => {
    const provider = await providerOpenAI.createProvider({ apiKey: 'test' })
    if (!isGenerationProvider(provider))
      throw new Error('Expected generation')
    expect(provider.generation('gpt-4.1')).toMatchObject({ protocol: 'responses', webSearch: { type: 'web_search' } })
    expect(provider.generation('future-model')).toMatchObject({ protocol: 'responses', webSearch: { type: 'web_search' } })
  })

  it('declares the hosted search tool of each provider on its own Responses endpoint', async () => {
    const xai = getGenerationProvider(await providerXAI.createProvider({ apiKey: 'test' }))
    expect(xai?.generation('grok-4.3')).toMatchObject({ protocol: 'responses', webSearch: { type: 'web_search' }, config: { baseURL: 'https://api.x.ai/v1/' } })

    const openRouter = getGenerationProvider(await providerOpenRouterAI.createProvider({ apiKey: 'test', api: 'responses' }))
    expect(openRouter?.generation('openai/gpt-5.1')).toMatchObject({ protocol: 'responses', webSearch: { type: 'openrouter:web_search' } })

    const claude = getGenerationProvider(await providerAnthropic.createProvider({ apiKey: 'test' }))
    expect(claude?.generation('claude-opus-5-5')).toMatchObject({ protocol: 'messages', webSearch: { type: 'web_search_20250305', name: 'web_search' } })
    const claudeOff = getGenerationProvider(await providerAnthropic.createProvider({ apiKey: 'test', webSearch: false }))
    expect(claudeOff?.generation('claude-opus-5-5')).not.toHaveProperty('webSearch', expect.anything())

    // Other endpoints do not speak these tool names, so a proxy gets no search.
    const proxied = getGenerationProvider(await providerXAI.createProvider({ apiKey: 'test', baseUrl: 'https://proxy.example.com/v1' }))
    expect(proxied?.generation('grok-4.3')).not.toHaveProperty('webSearch', expect.anything())
  })

  it('honors an explicit Chat Completions choice', async () => {
    const provider = await providerOpenAI.createProvider({ apiKey: 'test', api: 'chat-completions' })
    if (!isGenerationProvider(provider))
      throw new Error('Expected generation')
    expect(provider.generation('gpt-4.1').protocol).toBe('chat-completions')
  })

  it('honors search off and does not infer search for custom endpoints', async () => {
    for (const config of [{ webSearch: false }, { baseUrl: 'https://custom.test/v1', webSearch: true }]) {
      const provider = await providerOpenAI.createProvider({ apiKey: 'test', ...config })
      if (!isGenerationProvider(provider))
        throw new Error('Expected generation')
      const request = provider.generation('gpt-4.1')
      expect(request.protocol).toBe('responses')
      expect(request).not.toHaveProperty('webSearch', expect.anything())
    }
  })

  it('keeps compatible endpoints on Chat unless the user selects Responses', async () => {
    for (const api of ['chat-completions', 'responses'] as const) {
      const provider = await providerOpenAICompatible.createProvider({ api, baseUrl: 'https://custom.test/v1' })
      if (!isGenerationProvider(provider))
        throw new Error('Expected generation')
      expect(provider.generation('custom')).toMatchObject({ protocol: api, config: { baseURL: 'https://custom.test/v1' } })
    }
  })

  it('places reasoning in the selected protocol configuration', async () => {
    const provider = await providerOpenAI.createProvider({ apiKey: 'test' })
    if (!isGenerationProvider(provider))
      throw new Error('Expected generation')
    expect(provider.generation('gpt-5.1', { reasoning: 'enabled' })).toMatchObject({ config: { reasoningEffort: 'medium' } })
  })
})

it('adapts existing SDK instances once without replacing their provider definitions', async () => {
  const definition = providerOpenRouterAI
  const instance = await definition.createProvider({ apiKey: 'test' })
  const inference = getGenerationProvider(instance)
  expect(inference?.generation('model')).toMatchObject({ protocol: 'chat-completions', config: { model: 'model' } })
  if (!inference)
    throw new Error('Expected a chat inference provider')
  expect(getGenerationProvider(inference)).toBe(inference)
})

it('applies one reasoning choice to every request', async () => {
  const inference = getGenerationProvider(await providerOpenRouterAI.createProvider({ apiKey: 'test' }))
  if (!inference)
    throw new Error('Expected a chat inference provider')

  expect(withReasoning(inference, { reasoning: 'disabled' }).generation('model').config).toMatchObject({ reasoningEffort: 'none' })
  expect(withReasoning(inference, undefined).generation('model').config).not.toHaveProperty('reasoningEffort')
})

it('declares protocol and search settings without rendering a settings page', async () => {
  const schema = await providerOpenAI.createProviderConfig({ t: key => key, config: { api: 'chat-completions' } })
  if (!(schema instanceof z.ZodObject))
    throw new Error('Expected an object configuration schema')
  expect(schema.parse({ apiKey: 'test' })).toMatchObject({ api: 'responses', webSearch: true })
  expect(schema.shape.webSearch.meta()).toMatchObject({ disabled: true })
  const custom = await providerOpenAI.createProviderConfig({ t: key => key, config: { baseUrl: 'https://custom.test/v1', api: 'responses' } })
  if (!(custom instanceof z.ZodObject))
    throw new Error('Expected an object configuration schema')
  expect(custom.shape.webSearch.meta()).toMatchObject({ disabled: true })
})

// https://github.com/moeru-ai/airi/pull/2477#discussion_r4002606330
it('omits unsupported reasoning controls for OpenAI models (PR #2477)', async () => {
  // ROOT CAUSE:
  //
  // The provider sent an effort for every model, including unsupported `none`.
  // Exact catalog effort levels now gate the optional reasoning controls.
  for (const api of ['responses', 'chat-completions'] as const) {
    const provider = getGenerationProvider(await providerOpenAI.createProvider({ apiKey: 'test', api }))!
    for (const reasoning of ['enabled', 'disabled'] as const) {
      const { config } = provider.generation('gpt-4.1', { reasoning })
      expect(config).not.toHaveProperty('reasoning')
      expect(config).not.toHaveProperty('reasoningEffort')
    }
    expect(provider.generation('gpt-5', { reasoning: 'disabled' }).config).not.toHaveProperty('reasoningEffort')
    expect(provider.generation('gpt-5.1', { reasoning: 'disabled' }).config).toHaveProperty('reasoningEffort', 'none')
  }
})
