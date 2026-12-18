import type { AiriCard } from '../modules/airi-card'

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { useAiriCardStore } from '../modules/airi-card'
import { useConsciousnessStore } from '../modules/consciousness'
import { useCardAsk } from './card-ask'
import { useChatSessionStore } from './session-store'

const generateTextSpy = vi.fn()

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    locale: ref('en'),
    t: (key: string) => key,
    te: () => true,
  }),
}))

vi.mock('../../composables/text-generation', () => ({
  useTextGeneration: () => ({
    generateText: (selection: { providerId: string, model: string }) => {
      generateTextSpy(selection)
      return async () => 'card answer'
    },
  }),
}))

function createCard(name: string, provider: string, model: string): AiriCard {
  return {
    name,
    version: '1.0.0',
    description: '',
    systemPrompt: `I am ${name}`,
    extensions: {
      airi: {
        avatarModels: [],
        modules: {
          consciousness: { provider, model },
          vision: { provider: '', model: '' },
          speech: { provider: '', model: '', voice_id: '' },
        },
        agents: {},
      },
    },
  }
}

describe('useCardAsk', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    generateTextSpy.mockReset()
  })

  it('uses the session character model instead of the global consciousness store or activeCardId', async () => {
    const cardStore = useAiriCardStore()
    const consciousnessStore = useConsciousnessStore()
    const sessionStore = useChatSessionStore()

    consciousnessStore.activeProvider = 'global-provider'
    consciousnessStore.activeModel = 'global-model'
    cardStore.cards = new Map([
      ['stage-char', createCard('StageChar', 'stage-provider', 'stage-model')],
      ['chat-char', createCard('ChatChar', 'chat-provider', 'chat-model')],
    ])
    cardStore.activeCardId = 'stage-char'
    sessionStore.sessionMetas = {
      'session-chat': {
        sessionId: 'session-chat',
        userId: 'local',
        characterId: 'chat-char',
        createdAt: 1,
        updatedAt: 1,
      },
    }

    const { ask } = useCardAsk()
    const result = await ask({
      recipe: {
        id: 'recipe-1',
        name: 'Test Recipe',
        instructions: 'Answer concisely',
      } as never,
      sessionId: 'session-chat',
      card: 'status',
      text: 'Status card',
      prompt: 'What next?',
    })

    expect(result).toEqual({ value: 'card answer' })
    expect(generateTextSpy).toHaveBeenCalledWith({
      providerId: 'chat-provider',
      model: 'chat-model',
    })
  })
})
