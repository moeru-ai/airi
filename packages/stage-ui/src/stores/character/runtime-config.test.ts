import type { AiriCard } from '../modules/airi-card'

import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { useChatSessionStore } from '../chat/session-store'
import { useAiriCardStore } from '../modules/airi-card'
import { useArtistryStore } from '../modules/artistry'
import { useConsciousnessStore } from '../modules/consciousness'
import { useSpeechStore } from '../modules/speech'
import { useVisionStore } from '../modules/vision'
import { useProviderStore } from '../providers/provider'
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

  afterEach(() => vi.unstubAllEnvs())

  it.each(['', 'official-provider'])('ignores stale models even when the Steam card provider is "%s"', (provider) => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const cards = useAiriCardStore()
    const session = useChatSessionStore()
    const chat = useConsciousnessStore()
    const vision = useVisionStore()
    const speech = useSpeechStore()
    chat.activeProvider = 'official-provider'
    chat.activeModel = 'auto'
    vision.activeProvider = 'vision-official-provider'
    vision.activeModel = 'auto'
    speech.activeSpeechProvider = 'official-provider-speech'
    speech.activeSpeechModel = 'listed'
    speech.activeSpeechVoiceId = 'default-voice'
    const card = createCard({ name: 'Imported', consciousness: { provider, model: 'legacy-chat' } })
    card.extensions.airi.modules.vision = { provider: provider ? 'vision-official-provider' : '', model: 'legacy-vision' }
    card.extensions.airi.modules.speech = { provider: provider ? 'official-provider-speech' : '', model: 'legacy-speech', voice_id: 'legacy-voice' }
    cards.cards = new Map([['imported', card]])
    session.sessionMetas = { test: { sessionId: 'test', userId: 'local', characterId: 'imported', createdAt: 1, updatedAt: 1 } }

    const resolved = useCharacterRuntimeConfig().resolveForSession('test')!
    expect(resolved.consciousness.model).toBe('auto')
    expect(resolved.vision.model).toBe('auto')
    expect(resolved.speech).toMatchObject({ provider: 'official-provider-speech', model: 'listed', voice_id: 'default-voice' })
    expect(cards.characterModules.get('imported')).toEqual(cards.moduleDefaults)
    expect(cards.getCard('imported')?.extensions.airi.modules.consciousness.model).toBe('legacy-chat')
    expect(cards.getCard('imported')?.extensions.airi.modules.speech.model).toBe('legacy-speech')
  })

  it('uses another listed speech model only with a voice and ignores a stale inherited voice in Steam', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const providers = useProviderStore()
    const id = 'official-provider-speech'
    const speech = useSpeechStore()
    const cards = useAiriCardStore()
    const card = createCard({ name: 'Managed' })
    cards.cards = new Map([['card', card]])
    const own = cards.cards.get('card')!.extensions.airi.modules.speech
    speech.activeSpeechProvider = id
    speech.activeSpeechModel = 'primary'
    speech.activeSpeechVoiceId = 'primary-voice'
    providers.providerRuntimeState[id] = {
      models: ['primary', 'other'].map(model => ({ id: model, name: model, provider: id })),
      defaultModel: 'primary',
      modelStatus: 'ready',
      modelError: null,
    }
    own.voice_id = 'unknown'
    expect(cards.getModules('card').speech.voice_id).toBe('primary-voice')
    own.voice_id = ''
    own.model = 'other'
    expect(cards.getModules('card').speech.model).toBe('primary')
    own.voice_id = 'other-voice'
    expect(cards.getModules('card').speech).toEqual({ provider: id, model: 'other', voice_id: 'other-voice' })
  })

  it('leaves unused drawing instructions out of the Steam prompt', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const cards = useAiriCardStore()
    const imported = createCard({ name: 'Character', artistry: { provider: 'comfyui', model: 'legacy', widgetInstruction: 'Legacy tool instruction' } })
    cards.cards = new Map([['character', imported]])
    const prompt = cards.getSystemPrompt('character')
    expect(prompt).toContain('Persona of Character')
    expect(prompt).not.toContain('Legacy tool instruction')
    expect(imported.extensions.airi.modules.artistry?.widgetInstruction).toBe('Legacy tool instruction')
  })

  it('retains model-only overrides on a direct build', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'direct')
    const cards = useAiriCardStore()
    useConsciousnessStore().activeProvider = 'local'
    useConsciousnessStore().activeModel = 'default'
    cards.cards = new Map([['custom', createCard({ name: 'Custom', consciousness: { provider: '', model: 'custom' } })]])
    expect(cards.getModules('custom').consciousness).toEqual({ provider: 'local', model: 'custom' })
  })

  it('ignores external drawing and chat selections on imported Steam cards', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const cards = useAiriCardStore()
    useConsciousnessStore().activeProvider = 'official-provider'
    useConsciousnessStore().activeModel = 'auto'
    useArtistryStore().replicateApiKey = 'example'
    cards.cards = new Map([['legacy', createCard({
      name: 'Legacy',
      consciousness: { provider: 'openai', model: 'local' },
      artistry: { provider: 'comfyui', model: 'legacy', autonomousEnabled: true },
    })]])
    const runtime = useCharacterRuntimeConfig()
    const resolved = runtime.resolveForCharacter('legacy')!
    expect(resolved.consciousness.provider).toBe('official-provider')
    expect(resolved.consciousness.model).toBe('auto')
    expect(resolved.artistry.provider).toBe('none')
    expect(resolved.artistry.autonomousEnabled).toBe(false)
    expect(runtime.resolveAccountDefaults().artistry.globals.replicateApiKey).toBe('')
    expect(cards.cards.get('legacy')!.extensions.airi.modules.consciousness.provider).toBe('openai')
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
