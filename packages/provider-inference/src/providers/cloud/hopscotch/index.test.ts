import { describe, expect, it } from 'vitest'

import { getDefinedProvider } from '../../../index'
import { providerHopscotch, toHopscotchChatModels } from './index'

describe('hopscotch provider', () => {
  it('is registered with the Hopscotch endpoint as default', () => {
    expect(getDefinedProvider('hopscotch')).toBe(providerHopscotch)
  })

  it('keeps chat models and entries without endpoint data', () => {
    const models = toHopscotchChatModels([
      { id: 'example-embeddings/text-embedding', uniblock: { endpoint_families: ['embeddings'] } },
      { id: 'example-images/image-model', uniblock: { endpoint_families: ['image_generations'] } },
      { id: 'google-aistudio/gemini-4-neon', uniblock: { display_name: 'gemini-4-neon', context_window_tokens: 1048576, endpoint_families: ['chat_completions'] } },
      { id: 'example-chat/chat-model', uniblock: { endpoint_families: ['chat_completions', 'responses'] } },
      { id: 'example-unknown/model' },
    ])

    expect(models).toEqual([
      {
        id: 'google-aistudio/gemini-4-neon',
        name: 'gemini-4-neon',
        provider: 'hopscotch',
        contextLength: 1048576,
      },
      {
        id: 'example-chat/chat-model',
        name: 'example-chat/chat-model',
        provider: 'hopscotch',
        contextLength: undefined,
      },
      {
        id: 'example-unknown/model',
        name: 'example-unknown/model',
        provider: 'hopscotch',
        contextLength: undefined,
      },
    ])
  })
})
