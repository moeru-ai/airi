import type { ChatProvider, ProviderInstance } from '../../../types'

import { describe, expect, it } from 'vitest'

import { getDefinedProvider } from '../../../index'
import { DEMONROUTE_DEFAULT_BASE_URL, providerDemonRoute } from './index'

function isDemonRouteChatProvider(provider: ProviderInstance): provider is ChatProvider {
  return 'chat' in provider && typeof provider.chat === 'function'
}

describe('demonroute provider', () => {
  it('is registered with the DemonRoute endpoint as default', () => {
    expect(getDefinedProvider('demonroute')).toBe(providerDemonRoute)
    expect(DEMONROUTE_DEFAULT_BASE_URL).toBe('https://api.demonroute.com/v1/')
  })

  it('has default configuration and capabilities', () => {
    expect(providerDemonRoute.id).toBe('demonroute')
    expect(providerDemonRoute.name).toBe('DemonRoute')
    expect(providerDemonRoute.description).toBe('demonroute.com')
    expect(providerDemonRoute.tasks).toEqual(['chat'])
    expect(providerDemonRoute.capabilities?.chat?.reasoning?.of('test-model')).toEqual({
      choices: ['disabled', 'enabled'],
    })
    expect(providerDemonRoute.capabilities?.chat?.reasoning?.switchBody?.(true)).toEqual({
      chat_template_kwargs: { enable_thinking: true },
    })
    expect(providerDemonRoute.capabilities?.chat?.reasoning?.switchBody?.(false)).toEqual({
      chat_template_kwargs: { enable_thinking: false },
    })
  })

  it('creates provider with default baseUrl and handles reasoning options', async () => {
    const instance = await providerDemonRoute.createProvider({
      apiKey: 'dr-test-key',
    })

    if (!isDemonRouteChatProvider(instance))
      throw new Error('DemonRoute provider must support chat')

    const chatDefault = instance.chat('test-model')
    expect(chatDefault.config.baseURL).toBe(DEMONROUTE_DEFAULT_BASE_URL)
    expect(chatDefault.protocol).toBe('chat-completions')
    expect(chatDefault.model).toBeDefined()

    const chatReasoningEnabled = instance.chat('test-model', { reasoning: 'enabled' })
    expect(chatReasoningEnabled.config.baseURL).toBe(DEMONROUTE_DEFAULT_BASE_URL)
    expect(chatReasoningEnabled.model).toBeDefined()

    const chatReasoningDisabled = instance.chat('test-model', { reasoning: 'disabled' })
    expect(chatReasoningDisabled.config.baseURL).toBe(DEMONROUTE_DEFAULT_BASE_URL)
    expect(chatReasoningDisabled.model).toBeDefined()
  })

  it('validates apiKey is required for validation', () => {
    expect(providerDemonRoute.validationRequiredWhen?.({ apiKey: '' })).toBe(false)
    expect(providerDemonRoute.validationRequiredWhen?.({ apiKey: '  ' })).toBe(false)
    expect(providerDemonRoute.validationRequiredWhen?.({ apiKey: 'dr-valid' })).toBe(true)
  })
})
