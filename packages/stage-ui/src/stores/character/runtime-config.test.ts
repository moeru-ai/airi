import type { AiriCard } from '../modules/airi-card'

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { useChatSessionStore } from '../chat/session-store'
import { useAiriCardStore } from '../modules/airi-card'
import { useArtistryStore } from '../modules/artistry'
import { useConsciousnessStore } from '../modules/consciousness'
import { useCharacterRuntimeConfig } from './runtime-config'
import { useWindowCharacterStore } from './window-character'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    locale: ref('en'),
    t: (key: string) => key,
    te: () => true,
  }),
}))

function createCard(overrides: {
  name: string
  systemPrompt?: string
  consciousness?: { provider: string, model: string }
  artistry?: NonNullable<AiriCard['extensions']['airi']['modules']['artistry']>
}): AiriCard {
  return {
    name: overrides.name,
    version: '1.0.0',
    description: '',
    systemPrompt: overrides.systemPrompt ?? `Persona of ${overrides.name}`,
    extensions: {
      airi: {
        avatarModels: [],
        modules: {
          consciousness: overrides.consciousness ?? { provider: '', model: '' },
          vision: { provider: '', model: '' },
          speech: { provider: '', model: '', voice_id: '' },
          ...(overrides.artistry ? { artistry: overrides.artistry } : {}),
        },
        agents: {},
      },
    },
  }
}

describe('useCharacterRuntimeConfig & useWindowCharacterStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('resolves session character modules and artistry against global defaults instead of activeCardId', () => {
    const cardStore = useAiriCardStore()
    const consciousnessStore = useConsciousnessStore()
    const artistryStore = useArtistryStore()
    const sessionStore = useChatSessionStore()

    consciousnessStore.activeProvider = 'global-provider'
    consciousnessStore.activeModel = 'global-model'
    artistryStore.globalProvider = 'replicate'
    artistryStore.globalModel = 'global-art-model'
    artistryStore.globalPromptPrefix = 'global-prefix'
    // Simulate activeCardId overwriting transient artistry active fields for another character.
    artistryStore.activeProvider = 'comfyui'
    artistryStore.activeModel = 'stage-override-model'

    cardStore.cards = new Map([
      ['stage-char', createCard({
        name: 'StageChar',
        consciousness: { provider: 'stage-provider', model: 'stage-model' },
        artistry: { provider: 'comfyui', model: 'stage-override-model', autonomousEnabled: false },
      })],
      ['session-char', createCard({
        name: 'SessionChar',
        consciousness: { provider: 'session-provider', model: 'session-model' },
        artistry: { provider: '', model: '', promptPrefix: 'session-prefix', autonomousEnabled: true, autonomousTarget: 'assistant', spawnMode: 'bg' },
      })],
    ])
    cardStore.activeCardId = 'stage-char'

    sessionStore.sessionMetas = {
      'session-1': {
        sessionId: 'session-1',
        userId: 'local',
        characterId: 'session-char',
        createdAt: 1,
        updatedAt: 1,
      },
    }

    const runtimeConfig = useCharacterRuntimeConfig()
    const resolved = runtimeConfig.resolveForSession('session-1')

    expect(resolved?.characterId).toBe('session-char')
    expect(resolved?.consciousness.provider).toBe('session-provider')
    expect(resolved?.consciousness.model).toBe('session-model')
    // Must fall back to globalProvider/globalModel, never to StageChar's transient activeProvider/activeModel.
    expect(resolved?.artistry.provider).toBe('replicate')
    expect(resolved?.artistry.model).toBe('global-art-model')
    expect(resolved?.artistry.promptPrefix).toBe('session-prefix')
    expect(resolved?.artistry.autonomousEnabled).toBe(true)
    expect(resolved?.artistry.autonomousTarget).toBe('assistant')
    expect(resolved?.artistry.spawnMode).toBe('bg')
    expect(resolved?.systemPrompt).toContain('Persona of SessionChar')
  })

  it('returns undefined for a missing session instead of silently falling back to activeCardId', () => {
    const cardStore = useAiriCardStore()
    cardStore.cards = new Map([['stage-char', createCard({ name: 'StageChar' })]])
    cardStore.activeCardId = 'stage-char'

    const runtimeConfig = useCharacterRuntimeConfig()
    expect(runtimeConfig.resolveForSession('missing-session')).toBeUndefined()
    expect(runtimeConfig.resolveStageCharacter()?.characterId).toBe('stage-char')
  })

  it('keeps window-local character selection independent of activeCardId and repairs on deletion', () => {
    const cardStore = useAiriCardStore()
    cardStore.cards = new Map([
      ['alpha', createCard({ name: 'Alpha' })],
      ['beta', createCard({ name: 'Beta' })],
    ])
    cardStore.activeCardId = 'alpha'

    const windowCharacter = useWindowCharacterStore()
    // Initially seeds from stage character.
    expect(windowCharacter.windowCharacterId).toBe('alpha')

    windowCharacter.selectWindowCharacter('beta')
    expect(windowCharacter.windowCharacterId).toBe('beta')
    // Selecting a window character does not change the desktop stage character.
    expect(cardStore.activeCardId).toBe('alpha')

    // Deleting the window's character falls back to the surviving stage character.
    cardStore.cards = new Map([['alpha', createCard({ name: 'Alpha' })]])
    expect(windowCharacter.windowCharacterId).toBe('alpha')
  })
})
