import type { ChatProvider, ProviderInstance } from '../../../types'

import { describe, expect, it, vi } from 'vitest'

import { getDefinedProvider } from '../../../index'
import { providerSpicyGate, SPICYGATE_DEFAULT_BASE_URL, toSpicyGateChatModels } from './index'

function isSpicyGateChatProvider(provider: ProviderInstance): provider is ChatProvider {
  return 'chat' in provider && typeof provider.chat === 'function'
}

describe('spicygate provider', () => {
  it('is registered with the SpicyGate endpoint as default', () => {
    expect(getDefinedProvider('spicygate')).toBe(providerSpicyGate)
    expect(SPICYGATE_DEFAULT_BASE_URL).toBe('https://spicygate.cc/v1/')
  })

  it('has default metadata and omits non-standard reasoning switch overrides', () => {
    expect(providerSpicyGate.id).toBe('spicygate')
    expect(providerSpicyGate.name).toBe('SpicyGate')
    expect(providerSpicyGate.description).toBe('spicygate.cc')
    expect(providerSpicyGate.tasks).toEqual(['chat'])
    expect(providerSpicyGate.capabilities?.chat?.reasoning).toBeUndefined()
  })

  it('creates a chat-completions provider without injecting extra reasoning fields', async () => {
    const instance = await providerSpicyGate.createProvider({
      apiKey: 'sg-test-key',
    })

    if (!isSpicyGateChatProvider(instance))
      throw new Error('SpicyGate provider must support chat')

    const chatDefault = instance.chat('roleplay-chat')
    expect(chatDefault.config.baseURL).toBe(SPICYGATE_DEFAULT_BASE_URL)
    expect(chatDefault.protocol).toBe('chat-completions')
    expect(chatDefault.model).toBeDefined()
    expect(chatDefault.config.reasoningEffort).toBeUndefined()

    const chatWithRequestedSwitch = instance.chat('deepseek-v4.1-flash', { reasoning: 'disabled' })
    expect(chatWithRequestedSwitch.config.baseURL).toBe(SPICYGATE_DEFAULT_BASE_URL)
    expect(chatWithRequestedSwitch.config.reasoningEffort).toBeUndefined()
  })

  it('keeps only chat models from the mixed SpicyGate model catalog', () => {
    const models = toSpicyGateChatModels([
      {
        id: 'roleplay-chat',
        kind: 'chat',
        type: 'chat',
        label: 'Roleplay Chat',
        desc: 'Tuned for character consistency across long conversations.',
        input_modalities: ['text'],
        context_length: 524288,
      },
      {
        id: 'vision-chat',
        kind: 'chat',
        label: 'Vision Chat',
        input_modalities: ['text', 'image'],
        context_length: 131072,
      },
      {
        id: 'seedream-5.5',
        kind: 'image',
        type: 'image',
        label: 'Seedream 5.5',
      },
      {
        id: 'wan3-t2v',
        kind: 'video',
        type: 'video',
        label: 'Wan 3.0',
      },
      {
        id: 'custom-proxy-model',
        name: 'Custom Proxy Model',
      },
    ])

    expect(models).toEqual([
      {
        id: 'roleplay-chat',
        name: 'Roleplay Chat',
        provider: 'spicygate',
        description: 'Tuned for character consistency across long conversations.',
        inputModalities: ['text'],
        contextLength: 524288,
      },
      {
        id: 'vision-chat',
        name: 'Vision Chat',
        provider: 'spicygate',
        inputModalities: ['text', 'image'],
        contextLength: 131072,
        metadata: { abilities: { vision: true } },
      },
      {
        id: 'custom-proxy-model',
        name: 'Custom Proxy Model',
        provider: 'spicygate',
      },
    ])
  })

  it('fetches and filters models through extraMethods.listModels', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      object: 'list',
      data: [
        { id: 'deepseek-v4.1-flash', kind: 'chat', label: 'DeepSeek V4.1 Flash', context_length: 1048576 },
        { id: 'wan3-t2v', kind: 'video', label: 'Wan 3.0' },
      ],
    }))
    vi.stubGlobal('fetch', fetchMock)

    try {
      const instance = await providerSpicyGate.createProvider({ apiKey: 'sg-test-key' })
      const models = await providerSpicyGate.extraMethods?.listModels?.({
        apiKey: 'sg-test-key',
        baseUrl: 'https://spicygate.cc/v1',
      }, instance)

      expect(fetchMock).toHaveBeenCalledWith('https://spicygate.cc/v1/models', {
        headers: { Authorization: 'Bearer sg-test-key' },
      })
      expect(models).toEqual([
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          provider: 'spicygate',
          contextLength: 1048576,
        },
      ])
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('validates apiKey is required for validation', () => {
    expect(providerSpicyGate.validationRequiredWhen?.({ apiKey: '' })).toBe(false)
    expect(providerSpicyGate.validationRequiredWhen?.({ apiKey: '  ' })).toBe(false)
    expect(providerSpicyGate.validationRequiredWhen?.({ apiKey: 'sg-valid' })).toBe(true)
  })
})
