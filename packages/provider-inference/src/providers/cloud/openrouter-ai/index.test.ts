import type { ChatProvider, ChatRequestOptions } from '../../../types'

import { describe, expect, it } from 'vitest'

import { providerOpenRouterAI } from './index'

describe('providerOpenRouterAI', () => {
  it('maps AIRI reasoning modes to OpenRouter request fields', async () => {
    const provider = await providerOpenRouterAI.createProvider({
      apiKey: 'test-key',
    }) as ChatProvider<ChatRequestOptions>

    expect(provider.chat('openai/gpt-test', { reasoning: 'disabled' }).config).toMatchObject({
      reasoningEffort: 'none',
    })
    expect(provider.chat('openai/gpt-test', { reasoning: 'enabled' }).config).toMatchObject({
      reasoningEffort: 'medium',
    })
  })
})
