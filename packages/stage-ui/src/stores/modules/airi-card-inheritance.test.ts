import type { Session, User } from 'better-auth'

import type { AiriCard } from '../../types/airiCard'

import { readFile } from 'node:fs/promises'

import { PiniaColada } from '@pinia/colada'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, toRaw } from 'vue'

import { DEFAULT_ARTISTRY_WIDGET_SPAWNING_PROMPT } from '../../constants/prompts/character-defaults'
import { OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_TRANSCRIPTION_PROVIDER_ID } from '../../libs/providers/providers/official'
import { useAuthStore } from '../auth'
import { useProviderStore } from '../providers/provider'
import { useSyncPreferencesStore } from '../sync-preferences'
import { useAiriCardStore } from './airi-card'
import { useArtistryStore } from './artistry'
import { useConsciousnessStore } from './consciousness'
import { useHearingStore } from './hearing'
import { useSpeechStore } from './speech'
import { useVisionStore } from './vision'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ locale: { value: 'en' }, t: (key: string) => key }),
}))

// Node has no IndexedDB. An in-memory driver replaces the IndexedDB mounts.
vi.mock('../../database/storage', async (importOriginal) => {
  const { createStorage } = await import('unstorage')
  const { default: memoryDriver } = await import('unstorage/drivers/memory')
  return {
    ...await importOriginal<typeof import('../../database/storage')>(),
    storage: createStorage({ driver: memoryDriver() }),
  }
})

/** The card that `initialize` creates first on a device without cards. */
function starterCardId(cards: ReturnType<typeof useAiriCardStore>) {
  return [...cards.cards.keys()][0]
}

function card(provider = '', model = ''): AiriCard {
  return {
    name: 'Imported card',
    version: '1.0.0',
    description: '',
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

describe('card inheritance with real module stores', () => {
  beforeEach(() => {
    const pinia = createPinia()
    createApp({}).use(pinia).use(PiniaColada)
    setActivePinia(pinia)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ recommended: {}, voices: [], data: [] }))))
  })

  afterEach(() => vi.unstubAllGlobals())

  describe('managed Steam speech', () => {
    const provider = OFFICIAL_SPEECH_PROVIDER_ID
    const segment = { streamId: 'stream', intentId: 'intent', segmentId: 'part', sequence: 0, text: 'Hello', special: null, reason: 'flush', priority: 0, createdAt: 0 } as const
    const requests: { model: string, voice: string }[] = []
    const catalogs: string[] = []
    let modelRequests = 0
    let modelFailures = 0
    let voiceFailures = 0
    let voiceGate: Promise<void> | undefined

    beforeEach(() => {
      vi.stubEnv('VITE_DISTRIBUTION', 'steam')
      useSyncPreferencesStore().setEnabled('characters', false)
      requests.length = 0
      catalogs.length = 0
      modelRequests = 0
      modelFailures = 0
      voiceFailures = 0
      voiceGate = undefined
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        if (url.protocol === 'file:' && url.pathname.endsWith('/assets/live2d/models/hiyori_pro_zh.zip'))
          return new Response(new Uint8Array(await readFile(new URL('../../assets/live2d/models/hiyori_pro_zh.zip', import.meta.url))))
        if (url.pathname === '/api/v1/audio/models') {
          modelRequests++
          if (modelRequests <= modelFailures)
            return Response.json({}, { status: 503 })
          return Response.json({
            models: [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }, { id: 'voice-pack', name: 'Pack' }],
            default: 'first',
          })
        }
        if (url.pathname === '/api/v1/audio/voices') {
          const model = url.searchParams.get('model') ?? ''
          catalogs.push(model)
          await voiceGate
          if (catalogs.length <= voiceFailures)
            return Response.json({}, { status: 503 })
          const id = `${model}-voice`
          return Response.json({ voices: [{ id, name: id, languages: [] }], recommended: { en: id } })
        }
        if (url.pathname === '/api/v1/audio/speech') {
          const { model, voice } = await new Request(input, init).json()
          requests.push({ model, voice })
          return new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'audio/mpeg' } })
        }
        return Response.json({ flux: 0, flags: [], records: [], documents: [], data: [] })
      }))
    })

    afterEach(() => vi.unstubAllEnvs())

    async function login() {
      const now = new Date()
      useAuthStore().$patch({
        user: { id: 'user', name: 'User', email: 'user@example.com', emailVerified: true, createdAt: now, updatedAt: now },
        session: { id: 'login', token: 'session', userId: 'user', createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 3600000) },
        token: 'access',
      })
      const cards = useAiriCardStore()
      await cards.initialize()
      await cards.configureForAuthentication(true)
      return cards
    }

    function openReply(selection: AiriCard['extensions']['airi']['modules']['speech']) {
      const output = useSpeechStore().createOutput(
        { sessionId: 'session', turnId: 'turn' },
        selection,
        { playback: {} as never },
        {} as AudioContext,
      )
      if (!('synthesize' in output))
        throw new Error('Steam speech must synthesize individual segments')
      return output
    }

    // Opening the output before the first voice arrived left the whole reply silent. Its segments now share one wait.
    it('speaks the first reply when its voice arrives after the first text segment', async () => {
      const gate = Promise.withResolvers<void>()
      voiceGate = gate.promise
      try {
        const cards = await login()
        await vi.waitFor(() => expect(catalogs).toEqual(['first']))
        const output = openReply(cards.getModules(cards.activeCardId).speech)
        const first = output.synthesize(segment, new AbortController().signal)
        const second = output.synthesize({ ...segment, segmentId: 'part-2', sequence: 1, text: 'World' }, new AbortController().signal)
        expect(requests).toHaveLength(0)
        gate.resolve()
        await expect(first).resolves.toBeInstanceOf(Blob)
        await expect(second).resolves.toBeInstanceOf(Blob)
        expect(requests).toEqual([{ model: 'first', voice: 'first-voice' }, { model: 'first', voice: 'first-voice' }])
        expect(catalogs).toEqual(['first'])
      }
      finally {
        gate.resolve()
      }
    })

    // The first failed lookup used to leave speech empty until the settings page requested both catalogs again.
    it.each(['models', 'voices'])('recovers after a single 503 from the %s endpoint without opening settings', async (endpoint) => {
      modelFailures = Number(endpoint === 'models')
      voiceFailures = Number(endpoint === 'voices')
      const cards = await login()
      await vi.waitFor(() => expect(cards.getModules(cards.activeCardId).speech.voice_id).toBe('first-voice'), { timeout: 3500 })
      expect(modelRequests).toBe(1 + modelFailures)
      expect(catalogs).toHaveLength(1 + voiceFailures)
      expect(requests).toHaveLength(0)
    })

    it('limits catalog retries during an outage and recovers on a later turn', async () => {
      modelFailures = Number.POSITIVE_INFINITY
      const cards = await login()
      await useSpeechStore().prepareManagedSpeech()
      expect(modelRequests).toBe(3)
      expect(catalogs).toHaveLength(0)
      modelFailures = 0
      const output = openReply(cards.getModules(cards.activeCardId).speech)
      await output.synthesize(segment, new AbortController().signal)
      expect(modelRequests).toBe(4)
      expect(requests).toEqual([{ model: 'first', voice: 'first-voice' }])
    })

    it('stops waiting for this reply without cancelling discovery for the next one', async () => {
      const gate = Promise.withResolvers<void>()
      voiceGate = gate.promise
      try {
        const cards = await login()
        await vi.waitFor(() => expect(catalogs).toEqual(['first']))
        const output = openReply(cards.getModules(cards.activeCardId).speech)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const first = output.synthesize(segment, new AbortController().signal)
        await vi.advanceTimersByTimeAsync(6000)
        await expect(first).resolves.toBeNull()
        vi.useRealTimers()
        gate.resolve()
        await vi.waitFor(() => expect(useSpeechStore().activeSpeechVoiceId).toBe('first-voice'))
        expect(requests).toHaveLength(0)
        const next = openReply(cards.getModules(cards.activeCardId).speech)
        await next.synthesize(segment, new AbortController().signal)
        expect(requests).toEqual([{ model: 'first', voice: 'first-voice' }])
      }
      finally {
        vi.useRealTimers()
        gate.resolve()
      }
    })

    it('checks an unvisited character model before sending its first speech request', async () => {
      const cards = await login()
      await vi.waitFor(() => expect(useSpeechStore().activeSpeechVoiceId).toBe('first-voice'))
      const imported = card()
      imported.extensions.airi.modules.speech = { provider, model: 'second', voice_id: 'removed' }
      const id = await cards.addCard(imported, 'import')
      const output = openReply(cards.getModules(id).speech)
      await output.synthesize(segment, new AbortController().signal)
      expect(catalogs).toEqual(['first', 'second'])
      expect(requests).toEqual([{ model: 'first', voice: 'first-voice' }])
    })

    it.each(['cancel', 'disable', 'logout'])('discards a pending reply on %s', async (reason) => {
      const gate = Promise.withResolvers<void>()
      voiceGate = gate.promise
      try {
        const cards = await login()
        await vi.waitFor(() => expect(catalogs).toEqual(['first']))
        const output = openReply(cards.getModules(cards.activeCardId).speech)
        const cancel = new AbortController()
        const pending = output.synthesize(segment, cancel.signal)
        if (reason === 'cancel')
          cancel.abort()
        else if (reason === 'disable')
          useSpeechStore().enabled = false
        else
          useAuthStore().$patch({ user: null, session: null, token: null })
        await expect(pending).rejects.toHaveProperty('name', 'AbortError')
        gate.resolve()
        if (reason !== 'logout')
          await vi.waitFor(() => expect(useSpeechStore().activeSpeechVoiceId).toBe('first-voice'))
        expect(requests).toHaveLength(0)
      }
      finally {
        gate.resolve()
      }
    })

    // A voice on another listed model bypassed validation. Its own catalog decides whether the card inherits the default.
    it.each([
      ['second', 'removed', 'first', 'first-voice'],
      ['second', 'second-voice', 'second', 'second-voice'],
      ['voice-pack', 'voice-pack-voice', 'voice-pack', 'voice-pack-voice'],
    ])('checks the card voice %s/%s against its own catalog without changing the card', async (model, voice, expectedModel, expectedVoice) => {
      const cards = await login()
      const speech = useSpeechStore()
      await vi.waitFor(() => expect(speech.activeSpeechVoiceId).toBe('first-voice'))
      const imported = card()
      imported.extensions.airi.modules.speech = { provider, model, voice_id: voice }
      const id = await cards.addCard(imported, 'import')
      await speech.loadVoicesForCharacter(provider, model)
      const resolved = cards.getModules(id).speech
      const output = openReply(resolved)
      await output.synthesize(segment, new AbortController().signal)
      expect(requests).toEqual([{ model: expectedModel, voice: expectedVoice }])
      expect(resolved).toEqual({ provider, model: expectedModel, voice_id: expectedVoice })
      expect(cards.getCard(id)?.extensions.airi.modules.speech.voice_id).toBe(voice)
      expect(speech.activeSpeechVoiceId).toBe('first-voice')
    })
  })

  // https://github.com/moeru-ai/airi/pull/2332
  // ROOT CAUSE:
  // Empty fields skipped runtime writes, so the previous card became the default.
  // The module stores now hold only the defaults. An activation does not write them.
  it('keeps the global defaults when a card with its own values becomes active', async () => {
    const consciousness = useConsciousnessStore()
    consciousness.activeProvider = 'global-provider'
    consciousness.activeModel = 'global-model'
    const cards = useAiriCardStore()
    await cards.initialize()
    const explicit = await cards.addCard(card('card-provider', 'card-model'), 'import')
    const inherited = await cards.addCard(card(), 'import')
    await cards.activateCard(explicit)
    expect(cards.getModules(explicit).consciousness).toEqual({ provider: 'card-provider', model: 'card-model' })
    expect(consciousness.activeProvider).toBe('global-provider')
    expect(consciousness.activeModel).toBe('global-model')
    await cards.activateCard(inherited)
    expect(cards.getModules(inherited).consciousness).toEqual({ provider: 'global-provider', model: 'global-model' })
    expect(consciousness.activeProvider).toBe('global-provider')
    expect(consciousness.activeModel).toBe('global-model')
  })

  // https://github.com/moeru-ai/airi/pull/2332
  it('does not inherit a model from a different provider', async () => {
    const vision = useVisionStore()
    vision.activeProvider = 'global-provider'
    vision.activeModel = 'global-model'
    const cards = useAiriCardStore()
    await cards.initialize()
    const uploaded = card()
    uploaded.extensions.airi.modules.vision.provider = 'another-provider'
    const id = await cards.addCard(uploaded, 'import')
    await cards.activateCard(id)
    expect(cards.getModules(id).vision).toEqual({ provider: 'another-provider', model: '' })
    expect(vision.activeProvider).toBe('global-provider')
    expect(vision.activeModel).toBe('global-model')
  })

  // https://github.com/moeru-ai/airi/pull/2332
  // ROOT CAUSE:
  //
  // Cards from before v0.12.0 stored the unset global speech, `speech-noop`. It overrode the global speech,
  // so replies sent no speech request.
  //
  // We fixed this by giving a card no None for speech. A stored `speech-noop` inherits the global speech.
  it('speaks with the global speech setting for a card that stores the old no-speech placeholder', async () => {
    const speech = useSpeechStore()
    speech.activeSpeechProvider = 'speech-provider'
    speech.activeSpeechModel = 'global-model'
    speech.activeSpeechVoiceId = 'global-voice'
    const cards = useAiriCardStore()
    const old = card()
    old.extensions.airi.modules.speech.provider = 'speech-noop'
    cards.cards.set('default', old)

    await cards.initialize()

    expect(cards.getModules('default').speech).toEqual({ provider: 'speech-provider', model: 'global-model', voice_id: 'global-voice' })
    expect(speech.activeSpeechProvider).toBe('speech-provider')
  })

  it('keeps the default artistry instruction on a fresh profile', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    expect(cards.activeCard?.extensions.airi.modules.artistry?.widgetInstruction).toBe(DEFAULT_ARTISTRY_WIDGET_SPAWNING_PROMPT)
    expect(cards.systemPrompt).toContain(DEFAULT_ARTISTRY_WIDGET_SPAWNING_PROMPT)
  })

  it('restores defaults when an active override is cleared in the editor', async () => {
    const consciousness = useConsciousnessStore()
    consciousness.activeProvider = 'global-provider'
    consciousness.activeModel = 'global-model'
    const cards = useAiriCardStore()
    await cards.initialize()
    const id = await cards.addCard(card('card-provider', 'card-model'), 'import')
    await cards.activateCard(id)
    await cards.updateCard(id, card())
    expect(consciousness.activeProvider).toBe('global-provider')
    expect(consciousness.activeModel).toBe('global-model')
  })

  it('inherits a model only within the same provider', async () => {
    const consciousness = useConsciousnessStore()
    consciousness.activeProvider = 'global-provider'
    consciousness.activeModel = 'global-model'
    const cards = useAiriCardStore()
    await cards.initialize()
    const id = await cards.addCard(card('global-provider'), 'import')
    await cards.activateCard(id)
    expect(consciousness.activeModel).toBe('global-model')
    expect(cards.activeCard?.extensions.airi.modules.consciousness.model).toBe('')
  })

  it('keeps imported cards without an AIRI extension inherited', async () => {
    const consciousness = useConsciousnessStore()
    consciousness.activeProvider = 'global-provider'
    consciousness.activeModel = 'global-model'
    const cards = useAiriCardStore()
    await cards.initialize()
    const id = await cards.addCard({ name: 'Portable card', version: '1.0.0', description: '' }, 'import')
    expect(cards.getCard(id)?.extensions.airi.modules.consciousness).toEqual({ provider: '', model: '' })
  })

  it('preserves imported extension fields while filling module defaults', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    const uploaded = card()
    const extensions = {
      other: { theme: 'blue' },
      airi: {
        ...uploaded.extensions.airi,
        importedMetadata: { revision: 2 },
        modules: {
          ...uploaded.extensions.airi.modules,
          customModule: { enabled: true },
          speech: { ...uploaded.extensions.airi.modules.speech, customVoiceOptions: { volume: 0.7 }, rate: 1.2 },
        },
      },
    }
    const id = await cards.addCard({ ...uploaded, extensions }, 'import')
    expect(cards.getCard(id)?.extensions).toMatchObject(extensions)
  })

  it('does not restore a removed provider from saved defaults', async () => {
    const consciousness = useConsciousnessStore()
    consciousness.activeProvider = 'removed-provider'
    consciousness.activeModel = 'global-model'
    const cards = useAiriCardStore()
    await cards.initialize()
    const id = await cards.addCard(card('removed-provider', 'card-model'), 'import')
    await cards.activateCard(id)
    await cards.clearProviderSelections('removed-provider')
    expect(cards.moduleDefaults?.consciousness).toEqual({ provider: '', model: '' })
    expect(cards.getCard(id)?.extensions.airi.modules.consciousness).toEqual({ provider: '', model: '' })
    await cards.activateCard(starterCardId(cards))
    expect(consciousness.activeProvider).toBe('')
    expect(consciousness.activeModel).toBe('')
  })

  // https://github.com/moeru-ai/airi/issues/3154
  // ROOT CAUSE: Deleting a provider cleared only the defaults and the active card.
  // An inactive card restored the deleted provider when it became active.
  it('clears a deleted provider from inactive cards (Issue #3154)', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    const uploaded = card('removed-provider', 'card-model')
    uploaded.extensions.airi.modules.speech = { provider: 'removed-provider', model: 'tts-1', voice_id: 'alloy' }
    const id = await cards.addCard(uploaded, 'import')
    expect(cards.activeCardId).not.toBe(id)

    await cards.clearProviderSelections('removed-provider')

    expect(cards.getCard(id)?.extensions.airi.modules.consciousness).toEqual({ provider: '', model: '' })
    expect(cards.getCard(id)?.extensions.airi.modules.speech).toEqual({ provider: '', model: '', voice_id: '' })
    await cards.activateCard(id)
    expect(useConsciousnessStore().activeProvider).not.toBe('removed-provider')
    expect(useSpeechStore().activeSpeechProvider).toBe('speech-noop')
  })

  it('does not inherit a voice from a different speech model', async () => {
    const speech = useSpeechStore()
    speech.activeSpeechProvider = 'speech-provider'
    speech.activeSpeechModel = 'global-model'
    speech.activeSpeechVoiceId = 'global-voice'
    const cards = useAiriCardStore()
    await cards.initialize()
    const uploaded = card()
    uploaded.extensions.airi.modules.speech.model = 'card-model'
    const id = await cards.addCard(uploaded, 'import')
    await cards.activateCard(id)
    expect(cards.getModules(id).speech).toEqual({ provider: 'speech-provider', model: 'card-model', voice_id: '' })
    expect(cards.getModules(starterCardId(cards)).speech).toEqual({ provider: 'speech-provider', model: 'global-model', voice_id: 'global-voice' })
    expect(speech.activeSpeechModel).toBe('global-model')
    expect(speech.activeSpeechVoiceId).toBe('global-voice')
  })

  // ROOT CAUSE:
  //
  // Selecting Apple Vision stored an empty model on the card before the catalog
  // loaded. The catalog default changed only the runtime model, so applying the
  // card again restored the empty model.
  //
  // The vision store now holds the default, and the selection stores the catalog default there.
  // An activation does not write the vision store.
  it('keeps the catalog default of a selected vision provider when the card applies again', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    useProviderStore().providerRuntimeState = {
      'apple-vision': { models: [], defaultModel: 'system', modelStatus: 'ready', modelError: null },
    }

    await useVisionStore().selectProvider('apple-vision')
    expect(useVisionStore()).toMatchObject({ enabled: true, activeProvider: 'apple-vision', activeModel: 'system' })
    expect(cards.activeCard?.extensions.airi.modules.vision).toEqual({ provider: '', model: '' })

    await cards.activateCard(cards.activeCardId)

    expect(useVisionStore()).toMatchObject({ activeProvider: 'apple-vision', activeModel: 'system' })
    expect(cards.getModules(cards.activeCardId).vision).toEqual({ provider: 'apple-vision', model: 'system' })
  })

  it('keeps artistry models and options within their provider', async () => {
    const artistry = useArtistryStore()
    artistry.globalProvider = 'comfyui'
    artistry.globalModel = 'global-model'
    artistry.globalProviderOptions = { workflow: 'global-workflow' }
    const cards = useAiriCardStore()
    await cards.initialize()
    const uploaded = card()
    uploaded.extensions.airi.modules.artistry = { enabled: true, provider: 'replicate', model: '' }
    const id = await cards.addCard(uploaded, 'import')
    await cards.activateCard(id)
    expect(artistry.activeProvider).toBe('replicate')
    expect(artistry.activeModel).toBe('')
    expect(artistry.providerOptions).toBeUndefined()
    await cards.activateCard(starterCardId(cards))
    expect(artistry.activeModel).toBe('global-model')
    expect(artistry.providerOptions).toEqual({ workflow: 'global-workflow' })
  })

  it('keeps the defaults of a follower unchanged after a card snapshot', async () => {
    const leader = createPinia()
    createApp({}).use(leader).use(PiniaColada)
    setActivePinia(leader)
    const consciousness = useConsciousnessStore(leader)
    consciousness.activeProvider = 'global-provider'
    consciousness.activeModel = 'global-model'
    const cards = useAiriCardStore(leader)
    await cards.initialize()
    const id = await cards.addCard(card('card-provider', 'card-model'), 'import')
    await cards.activateCard(id)
    const snapshot = structuredClone({
      cards: toRaw(cards.cards),
      activeCardId: cards.activeCardId,
    })

    const follower = createPinia()
    createApp({}).use(follower).use(PiniaColada)
    setActivePinia(follower)
    const followerConsciousness = useConsciousnessStore(follower)
    followerConsciousness.activeProvider = 'global-provider'
    followerConsciousness.activeModel = 'global-model'
    const followerCards = useAiriCardStore(follower)
    const updates = vi.fn()
    followerConsciousness.$subscribe(updates, { flush: 'sync' })
    followerCards.$patch(snapshot)
    await nextTick()
    // Applying a card snapshot must not start another runtime transition.
    expect(updates).not.toHaveBeenCalled()
    await followerCards.initialize()
    expect(followerCards.getModules(id).consciousness).toEqual({ provider: 'card-provider', model: 'card-model' })
    await followerCards.activateCard(starterCardId(followerCards))
    expect(followerConsciousness.activeProvider).toBe('global-provider')
    expect(followerConsciousness.activeModel).toBe('global-model')
  })

  // A stalled official ASR catalog request must not hold login setup, card edits, or logout cleanup.
  it('finishes login setup before the official transcription catalog answers', async () => {
    const user: User = {
      id: 'user-1',
      name: 'User',
      email: 'user@example.com',
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    const session: Session = {
      id: 'session-1',
      token: 'server-session-token',
      userId: user.id,
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    useAuthStore().$patch({ session, token: 'access-token', user })
    let answerCatalog: (response: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/audio/transcriptions/models'))
        return await new Promise<Response>(resolve => answerCatalog = resolve)
      return new Response(JSON.stringify({ recommended: {}, voices: [], data: [] }))
    }))
    const cards = useAiriCardStore()
    await cards.initialize()

    await cards.configureForAuthentication(true)

    const hearing = useHearingStore()
    expect(hearing.activeTranscriptionProvider).toBe(OFFICIAL_TRANSCRIPTION_PROVIDER_ID)

    answerCatalog(Response.json({ records: [] }))
    await vi.waitFor(() => expect(hearing.activeTranscriptionProvider).toBe(''))
    expect(useProviderStore().providerAvailabilityOverrides[OFFICIAL_TRANSCRIPTION_PROVIDER_ID]).toBe(false)
  })

  it('keeps card overrides unchanged across login, logout, and another activation', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    const id = await cards.addCard(card('official-provider', 'auto'), 'import')
    await cards.activateCard(id)
    await cards.configureForAuthentication(true)
    expect(useConsciousnessStore().activeProvider).toBe('official-provider')
    await cards.configureForAuthentication(false)
    expect(useConsciousnessStore().activeProvider).toBe('')
    await cards.activateCard(starterCardId(cards))
    await cards.activateCard(id)
    expect(useConsciousnessStore().activeProvider).toBe('')
    expect(cards.activeCard?.extensions.airi.modules.consciousness).toEqual({ provider: 'official-provider', model: 'auto' })
    await cards.configureForAuthentication(true)
    expect(useConsciousnessStore().activeModel).toBe('auto')
  })

  // https://github.com/moeru-ai/airi/pull/2490#discussion_r3959813216
  // ROOT CAUSE:
  //
  // The speech store observed authentication directly. This leaked official
  // provider policy into a generic module and ran in every renderer.
  //
  // Before: an auth snapshot started voice loading before the leader-owned
  // card setup completed.
  //
  // We fixed this by loading auth-owned voices after card setup applies the
  // effective provider, model, and voice in the synchronization leader.
  it('loads official voices through authenticated card setup', async () => {
    const speechStore = useSpeechStore()
    speechStore.activeSpeechProvider = OFFICIAL_SPEECH_PROVIDER_ID
    speechStore.activeSpeechModel = 'auto'
    await nextTick()

    const voiceRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/api/v1/audio/voices')) {
        voiceRequests.push(url)
        return Response.json({
          recommended: { 'en-US': 'voice-a' },
          voices: [{ id: 'voice-a', name: 'Voice A', languages: ['en-US'] }],
        })
      }
      return Response.json({ flux: 0 })
    }))

    const user: User = {
      id: 'user-1',
      name: 'AIRI User',
      email: 'user@example.com',
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    const session: Session = {
      id: 'session-1',
      token: 'server-session-token',
      userId: user.id,
      expiresAt: new Date('2026-12-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    useAuthStore().$patch({ session, token: 'restored-access-token', user })
    await nextTick()
    expect(voiceRequests).toHaveLength(0)

    const cards = useAiriCardStore()
    await cards.initialize()
    await cards.configureForAuthentication(true)

    await vi.waitFor(() => {
      expect(voiceRequests).toHaveLength(1)
      expect(speechStore.activeSpeechVoiceId).toBe('voice-a')
    })
  })

  it('gives an inherited card the voice that the official catalog picks after login', async () => {
    // ROOT CAUSE:
    //
    // Login stored the defaults before the voice catalog loaded. The catalog picked a voice later, but the defaults
    // kept an empty one, so replies failed with "Speech requires a model and voice".
    //
    // The fix keeps inherited defaults in step with the runtime modules.
    const speechStore = useSpeechStore()
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes('/api/v1/audio/voices')) {
        return Response.json({
          recommended: { 'en-US': 'voice-a' },
          voices: [{ id: 'voice-a', name: 'Voice A', languages: ['en-US'] }],
        })
      }
      return Response.json({ flux: 0 })
    }))
    const user: User = {
      id: 'user-1',
      name: 'AIRI User',
      email: 'user@example.com',
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    const session: Session = {
      id: 'session-1',
      token: 'server-session-token',
      userId: user.id,
      expiresAt: new Date('2026-12-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    useAuthStore().$patch({ session, token: 'restored-access-token', user })
    await nextTick()

    const cards = useAiriCardStore()
    await cards.initialize()
    await cards.configureForAuthentication(true)

    await vi.waitFor(() => expect(speechStore.activeSpeechVoiceId).toBe('voice-a'))
    await vi.waitFor(() => expect(cards.getModules(cards.activeCardId).speech).toMatchObject({
      provider: OFFICIAL_SPEECH_PROVIDER_ID,
      voice_id: 'voice-a',
    }))
  })

  // https://github.com/moeru-ai/airi/pull/2490#discussion_r3960117808
  // ROOT CAUSE:
  // Authentication setup awaited the optional voice catalog. A pending response
  // blocked login completion, card edits, and queued logout configuration.
  // Refresh voices outside the authentication transition's pending operation.
  it('completes authentication and logout while voice discovery is pending', async () => {
    const speechStore = useSpeechStore()
    speechStore.activeSpeechProvider = OFFICIAL_SPEECH_PROVIDER_ID
    speechStore.activeSpeechModel = 'auto'
    await nextTick()

    let finishVoices!: (response: Response) => void
    const pendingVoices = new Promise<Response>((resolve) => {
      finishVoices = resolve
    })
    const voiceRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input)
      if (url.includes('/api/v1/audio/voices')) {
        voiceRequests.push(url)
        return pendingVoices
      }
      return Response.json({ flux: 0 })
    }))

    const user: User = {
      id: 'user-1',
      name: 'AIRI User',
      email: 'user@example.com',
      emailVerified: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    const session: Session = {
      id: 'session-1',
      token: 'server-session-token',
      userId: user.id,
      expiresAt: new Date('2026-12-01T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }
    useAuthStore().$patch({ session, token: 'restored-access-token', user })
    await nextTick()
    expect(voiceRequests).toHaveLength(0)

    const cards = useAiriCardStore()
    await cards.initialize()
    let configured = false
    const setup = cards.configureForAuthentication(true).then(() => {
      configured = true
    })
    try {
      await vi.waitFor(() => expect(voiceRequests).toHaveLength(1))
      await vi.waitFor(() => expect(configured).toBe(true))
      await cards.addCard(card(), 'import')
      await cards.configureForAuthentication(false)
      expect(speechStore.activeSpeechProvider).toBe('speech-noop')
    }
    finally {
      finishVoices(Response.json({ recommended: {}, voices: [] }))
      await setup
    }
  })

  it('does not write login defaults into empty uploaded-card fields', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    const id = await cards.addCard(card(), 'import')
    await cards.activateCard(id)
    await cards.configureForAuthentication(true)
    expect(useConsciousnessStore().activeModel).toBe('auto')
    expect(cards.activeCard?.extensions.airi.modules.consciousness).toEqual({ provider: '', model: '' })
    await cards.configureForAuthentication(false)
    expect(cards.activeCard?.extensions.airi.modules.speech.provider).toBe('')
    expect(useSpeechStore().activeSpeechProvider).toBe('speech-noop')
  })

  // https://github.com/moeru-ai/airi/pull/2332#discussion_r3820590225
  it('keeps model and voice overrides after login fills inherited providers', async () => {
    const cards = useAiriCardStore()
    await cards.initialize()
    const uploaded = card('', 'card-model')
    uploaded.extensions.airi.modules.speech.voice_id = 'card-voice'
    const id = await cards.addCard(uploaded, 'import')
    await cards.activateCard(id)
    await cards.configureForAuthentication(true)
    expect(useConsciousnessStore().activeProvider).toBe('official-provider')
    expect(useConsciousnessStore().activeModel).toBe('auto')
    expect(cards.getModules(id).consciousness).toEqual({ provider: 'official-provider', model: 'card-model' })
    expect(cards.getModules(id).speech.voice_id).toBe('card-voice')
    expect(cards.activeCard?.extensions.airi.modules.consciousness.provider).toBe('')
    expect(cards.activeCard?.extensions.airi.modules.speech.provider).toBe('')
  })
})
