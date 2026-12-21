import type { LeadershipMode } from 'pinia-plugin-synced'

import en from '@proj-airi/i18n/locales/en'

import { PiniaColada } from '@pinia/colada'
import { getDeviceSettingValue, seedDeviceSetting } from '@proj-airi/stage-shared/storage'
import { createPinia, disposePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, toRaw } from 'vue'
import { createI18n } from 'vue-i18n'

import { documentSyncRepo } from '../database/repos/document-sync.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { exportData, importData } from '../libs/data-transfer'
import { injectKeyPiniaSynced } from '../libs/pinia/synced-context'
import { toStoredVoiceprint } from '../libs/voice/voiceprint'
import { useDisplayModelsStore } from '../stores/display-models'
import { useMemoryStore } from '../stores/memory'
import { useModsServerChannelStore } from '../stores/mods/api/channel-server'
import { useAiriCardStore } from '../stores/modules/airi-card'
import { useConsciousnessStore } from '../stores/modules/consciousness'
import { useConsciousnessSettingsStore } from '../stores/modules/consciousness-settings'
import { useDiscordStore } from '../stores/modules/discord'
import { useFactorioStore } from '../stores/modules/gaming-factorio'
import { useMinecraftStore } from '../stores/modules/gaming-minecraft'
import { useHearingStore } from '../stores/modules/hearing'
import { useHomeAssistantStore } from '../stores/modules/home-assistant'
import { usePhotonStore } from '../stores/modules/photon'
import { useSpeechStore } from '../stores/modules/speech'
import { useVisionStore } from '../stores/modules/vision'
import { useWebSearchStore } from '../stores/modules/web-search'
import { useProviderConfigStore } from '../stores/providers/config'
import { useProviderStore } from '../stores/providers/provider'
import { useRecipesStore } from '../stores/recipes'
import { useVoiceprintStore } from '../stores/voiceprint'
import { useDataMaintenance } from './use-data-maintenance'

// Keep the model runtime outside this store regression. Voice selection needs no model download.
vi.mock('../libs/inference/adapters/kokoro', () => ({
  getKokoroAdapter: async () => ({
    state: 'ready',
    loadModel: vi.fn(async () => undefined),
    getVoices: () => ({ af_heart: { language: 'en-us', name: 'Heart', gender: 'Female' } }),
  }),
}))

const cleanups: Array<() => void | Promise<void>> = []

/** Mounts the maintenance composable with real stores and a separate synchronization runtime. */
function mountMaintenance(namespace: string, leadership: LeadershipMode) {
  const pinia = createPinia()
  const runtime = createSyncedPiniaPlugin({ namespace, leadership })
  pinia.use(runtime.plugin)
  const pendingActions = new Set<symbol>()
  pinia.use(({ store }) => {
    store.$onAction(({ after, onError }) => {
      const action = Symbol('pending action')
      pendingActions.add(action)
      const settled = () => {
        pendingActions.delete(action)
      }
      after(settled)
      onError(settled)
    })
  })
  // https://github.com/moeru-ai/airi/pull/2477
  // ROOT CAUSE:
  // Maintenance initializes the module channel. A local server can send events
  // after this test destroys Pinia. Isolate the transport and close it before teardown.
  const channel = useModsServerChannelStore(pinia)
  void channel.initialize({ connector: () => ({
    connect: () => ({ send: vi.fn(), close: vi.fn() }),
  }) })
  let maintenance: ReturnType<typeof useDataMaintenance> | undefined
  const app = createApp({
    setup() {
      maintenance = useDataMaintenance()
      return () => null
    },
  })
  app.provide(injectKeyPiniaSynced, runtime)
    .use(pinia)
    .use(PiniaColada)
    .use(createI18n({ legacy: false, locale: 'en', messages: { en } }))
    .mount(document.createElement('div'))
  cleanups.push(async () => {
    // Imported settings wake asynchronous store watchers. Finish their actions before the transport closes.
    await nextTick()
    await vi.waitFor(() => expect(pendingActions.size).toBe(0))
    app.unmount()
    channel.dispose()
    disposePinia(pinia)
    runtime.dispose()
  })
  if (!maintenance)
    throw new Error('Maintenance composable did not initialize')
  return { pinia, runtime, maintenance }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

// https://github.com/moeru-ai/airi/issues/3154
// ROOT CAUSE:
// Reset removed provider settings but kept module defaults and card overrides.
// Clear unavailable selections in leader actions, including inactive cards, without changing consciousness.
it.each(['leader-only', 'follower-only'] as const)('clears unavailable module providers on every card from %s (Issue #3154)', async (leadership) => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [], data: [] })))
  const namespace = `maintenance:${crypto.randomUUID()}`
  const leader = mountMaintenance(namespace, 'leader-only')
  await vi.waitFor(() => expect(leader.runtime.isLeader()).toBe(true))
  const { pinia } = leader
  const providers = useProviderConfigStore(pinia)
  for (const definitionId of ['openai', 'openai-audio-speech', 'openai-audio-transcription']) {
    providers.providers[definitionId] = {
      id: definitionId,
      definitionId,
      config: { apiKey: 'test-key' },
      status: 'configured',
      configuredBy: 'user',
    }
  }
  const consciousness = useConsciousnessStore(pinia)
  consciousness.activeProvider = 'openai'
  consciousness.activeModel = 'chat-model'
  const vision = useVisionStore(pinia)
  vision.activeProvider = 'vision-openai'
  vision.activeModel = 'vision-model'
  vision.customModelName = 'custom-vision-model'
  const speech = useSpeechStore(pinia)
  await speech.selectProviderModel('openai-audio-speech', 'tts-1', 'alloy')
  speech.pitch = 2
  const hearing = useHearingStore(pinia)
  hearing.activeTranscriptionProvider = 'openai-audio-transcription'
  hearing.activeTranscriptionModel = 'whisper-1'
  hearing.activeCustomModelName = 'custom-transcription-model'
  hearing.autoSendDelay = 1234
  const cards = useAiriCardStore(pinia)
  await cards.initialize()
  const inheritedId = await cards.addCard(structuredClone(toRaw(cards.activeCard!)), 'duplicate')
  const partial = structuredClone(toRaw(cards.activeCard!))
  partial.extensions.airi.modules.vision.model = 'card-vision-model'
  partial.extensions.airi.modules.speech.model = 'tts-1'
  partial.extensions.airi.modules.speech.voice_id = 'echo'
  const partialId = await cards.addCard(partial, 'duplicate')
  const explicit = structuredClone(toRaw(cards.activeCard!))
  explicit.extensions.airi.modules = {
    ...explicit.extensions.airi.modules,
    consciousness: { provider: 'openai', model: 'card-chat-model' },
    vision: { provider: 'vision-openai', model: 'card-vision-model' },
    speech: { provider: 'openai-audio-speech', model: 'tts-1', voice_id: 'echo' },
  }
  const inactiveId = await cards.addCard(explicit, 'duplicate')
  const activeId = await cards.addCard(explicit, 'duplicate')
  await cards.activateCard(activeId)
  const caller = leadership === 'leader-only' ? leader : mountMaintenance(namespace, leadership)
  await vi.waitFor(() => expect(caller.runtime.getLeaderId()).toBe(leader.runtime.participantId))
  await vi.waitFor(() => expect(useAiriCardStore(caller.pinia).activeCardId).toBe(activeId))
  const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

  await caller.maintenance.resetProvidersSettings()

  expect(providers.providers.openai).toBeUndefined()
  expect(vision.activeProvider).toBe('')
  expect(vision.activeModel).toBe('')
  expect(vision.customModelName).toBe('')
  expect(speech.activeSpeechProvider).toBe('speech-noop')
  expect(speech.activeSpeechModel).toBe('')
  expect(speech.activeSpeechVoiceId).toBe('')
  expect(hearing.activeTranscriptionProvider).toBe('')
  expect(hearing.activeTranscriptionModel).toBe('')
  expect(hearing.activeCustomModelName).toBe('')
  expect(hearing.autoSendDelay).toBe(1234)
  expect(speech.pitch).toBe(2)
  expect(consciousness.activeProvider).toBe('openai')
  expect(consciousness.activeModel).toBe('chat-model')
  expect(cards.getModules(activeId).consciousness).toEqual({ provider: 'openai', model: 'card-chat-model' })
  for (const id of [activeId, inactiveId, inheritedId, partialId]) {
    expect(cards.getModules(id)?.vision).toEqual({ provider: '', model: '' })
    expect(cards.getModules(id)?.speech).toEqual({ provider: 'speech-noop', model: '', voice_id: '' })
  }
  expect(cards.getCard(inactiveId)?.extensions.airi.modules.consciousness).toEqual({ provider: 'openai', model: 'card-chat-model' })
  expect(cards.getCard(partialId)?.extensions.airi.modules.speech).toEqual({ provider: '', model: '', voice_id: '' })
  await cards.activateCard(inactiveId)
  expect(speech.activeSpeechProvider).toBe('speech-noop')
  await cards.activateCard(inheritedId)
  expect(vision.activeProvider).toBe('')
  expect(consciousness.activeModel).toBe('chat-model')
  await vi.waitFor(() => expect(useHearingStore(caller.pinia).activeTranscriptionProvider).toBe(''))
  await vi.waitFor(() => expect(useSpeechStore(caller.pinia).activeSpeechProvider).toBe('speech-noop'))
  await nextTick()
  expect(traffic.mock.calls.filter(([message]) => JSON.stringify(message).includes('replaceState'))).toHaveLength(0)
})

// https://github.com/moeru-ai/airi/issues/3154
// ROOT CAUSE:
// Clearing every selection also removes usable local providers. Clear only providers that need removed settings.
// An unavailable explicit override inherits the global speech setting. A card has no None for speech.
it('preserves usable local selections and clears unavailable card overrides (Issue #3154)', async () => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [], data: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const speech = useSpeechStore(pinia)
  await speech.selectProviderModel('kokoro-local', 'fp32', 'af_heart')
  const hearing = useHearingStore(pinia)
  hearing.activeTranscriptionProvider = 'browser-web-speech-api'
  hearing.activeTranscriptionModel = 'web-speech-api'
  const cards = useAiriCardStore(pinia)
  await cards.initialize()
  await vi.waitFor(() => expect(useProviderStore(pinia).moduleSpeechProvidersMetadata.some(provider => provider.id === 'kokoro-local')).toBe(true))
  const explicit = structuredClone(toRaw(cards.activeCard!))
  explicit.extensions.airi.modules.speech = { provider: 'openai-audio-speech', model: 'tts-1', voice_id: 'alloy' }
  const unavailableId = await cards.addCard(explicit, 'duplicate')

  await maintenance.resetProvidersSettings()

  expect(speech.activeSpeechProvider).toBe('kokoro-local')
  expect(speech.activeSpeechModel).toBe('fp32')
  expect(speech.activeSpeechVoiceId).toBe('af_heart')
  expect(hearing.activeTranscriptionProvider).toBe('browser-web-speech-api')
  expect(hearing.activeTranscriptionModel).toBe('web-speech-api')
  expect(cards.getCard(unavailableId)?.extensions.airi.modules.speech).toMatchObject({ provider: '', model: '', voice_id: '' })
  expect(cards.getModules(unavailableId)?.speech).toEqual({ provider: 'kokoro-local', model: 'fp32', voice_id: 'af_heart' })
  const snapshot = structuredClone(toRaw(cards.cards))
  await maintenance.resetProvidersSettings()
  await nextTick()
  expect(toRaw(cards.cards)).toEqual(snapshot)
  expect(speech.activeSpeechVoiceId).toBe('af_heart')
})

// https://github.com/moeru-ai/airi/issues/3154
// ROOT CAUSE:
// Custom provider IDs lose their definitions after reset. Account-owned providers also lose settings despite needing no API key.
// Clear both selections before a card initializes, and keep consciousness unchanged.
it('clears removed custom IDs and account-owned providers before card initialization (Issue #3154)', async () => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [], data: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const providers = useProviderConfigStore(pinia)
  providers.providers['custom-speech'] = {
    id: 'custom-speech',
    definitionId: 'openai-audio-speech',
    config: { apiKey: 'test-key' },
    status: 'configured',
    configuredBy: 'user',
  }
  providers.providers['custom-vision'] = {
    id: 'custom-vision',
    definitionId: 'openai',
    config: { apiKey: 'test-key' },
    status: 'configured',
    configuredBy: 'user',
  }
  const consciousness = useConsciousnessStore(pinia)
  consciousness.activeProvider = 'openai'
  consciousness.activeModel = 'chat-model'
  const speech = useSpeechStore(pinia)
  await speech.selectProviderModel('custom-speech', 'tts-1', 'alloy')
  const vision = useVisionStore(pinia)
  vision.activeProvider = 'custom-vision'
  vision.activeModel = 'vision-model'
  const hearing = useHearingStore(pinia)
  hearing.activeTranscriptionProvider = 'official-provider-transcription'
  hearing.activeTranscriptionModel = 'auto'
  expect(useAiriCardStore(pinia).activeCard).toBeUndefined()

  await maintenance.resetProvidersSettings()

  expect(speech.activeSpeechProvider).toBe('speech-noop')
  expect(speech.activeSpeechVoiceId).toBe('')
  expect(vision.activeProvider).toBe('')
  expect(vision.activeModel).toBe('')
  expect(hearing.activeTranscriptionProvider).toBe('')
  expect(hearing.activeTranscriptionModel).toBe('')
  expect(consciousness.activeProvider).toBe('openai')
  expect(consciousness.activeModel).toBe('chat-model')
})

// https://github.com/moeru-ai/airi/pull/2490#discussion_r3968502055
// ROOT CAUSE: Sequential awaits stopped independent module cleanup after one
// leader RPC failed. Every reset must settle before the caller receives the error.
it.each(['resetSettings', 'resetState'])('continues independent module resets when the %s RPC fails', async (action) => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const namespace = `maintenance:${crypto.randomUUID()}`
  const leader = mountMaintenance(namespace, 'leader-only')
  await vi.waitFor(() => expect(leader.runtime.isLeader()).toBe(true))
  const follower = mountMaintenance(namespace, 'follower-only')
  await vi.waitFor(() => expect(follower.runtime.getLeaderId()).toBe(leader.runtime.participantId))
  const { pinia } = follower
  await useConsciousnessSettingsStore(pinia).setReasoning(true)
  useMinecraftStore(pinia).latestRuntimeContextText = 'previous context'
  // A policy that a module reset must clear, so the picker cannot restore it.
  const homeAssistant = useHomeAssistantStore(pinia)
  homeAssistant.exposureMode = 'deny'
  homeAssistant.deniedEntities = ['lock.front_door']
  const modules = [
    useHearingStore(pinia),
    homeAssistant,
    useSpeechStore(pinia),
    useConsciousnessStore(pinia),
    useWebSearchStore(pinia),
    useDiscordStore(pinia),
    usePhotonStore(pinia),
    useFactorioStore(pinia),
    useMinecraftStore(pinia),
  ]
  const resetModules: string[] = []
  for (const module of modules) {
    module.$onAction(({ name }) => {
      if (name === 'resetState')
        resetModules.push(module.$id)
    })
  }
  const postMessage = BroadcastChannel.prototype.postMessage
  vi.spyOn(BroadcastChannel.prototype, 'postMessage').mockImplementation(function (this: BroadcastChannel, message) {
    if (JSON.stringify(message).includes(`"${action}"`))
      throw new Error('Reset transport unavailable')
    postMessage.call(this, message)
  })
  await expect(follower.maintenance.resetModulesSettings()).rejects.toThrow('Reset transport unavailable')
  expect(resetModules).toEqual(modules.map(module => module.$id))
  expect(useMinecraftStore(pinia).latestRuntimeContextText).toBe('')
  expect(homeAssistant.exposureMode).toBe('all')
  expect(homeAssistant.deniedEntities).toEqual([])
  expect(useConsciousnessSettingsStore(leader.pinia).reasoning).toBe(action === 'resetState')
})

// ROOT CAUSE:
// Deleting all data kept long-term memories and recipes, so the character still knew facts about the owner.
it('forgets what the character learned when modules reset', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const memory = useMemoryStore(pinia)
  const recipes = useRecipesStore(pinia)
  await memory.write({ description: 'What the owner likes to be called.', body: 'Yumeka.' }, 'default')
  await recipes.add({ name: 'Check in', description: '', instructions: 'Greet softly.', keywords: [], enabled: true })

  await maintenance.resetModulesSettings()

  expect(memory.entries).toEqual([])
  expect(recipes.recipes.filter(recipe => recipe.source === 'user')).toEqual([])
})

it('removes downloaded speech models when all data is deleted', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const origin = await navigator.storage.getDirectory()
  const root = await origin.getDirectoryHandle('airi-model-assets', { create: true })
  const stored = await (await root.getDirectoryHandle('speech', { create: true }))
    .getDirectoryHandle('v1', { create: true })
  const writable = await (await stored.getFileHandle('data', { create: true })).createWritable()
  await writable.write('model data')
  await writable.close()
  const { runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))

  await maintenance.deleteAllData()

  await expect(origin.getDirectoryHandle('airi-model-assets')).rejects.toThrow()
})

it('removes the voiceprints when all data is deleted', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  seedDeviceSetting('voiceprint.records', [toStoredVoiceprint({ embedding: new Float32Array([1, 0]), seconds: 8 }, { id: 'voiceprint-1', label: '', createdAt: Date.now() })])
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  expect(useVoiceprintStore(pinia).records).toHaveLength(1)

  await maintenance.deleteAllData()

  expect(useVoiceprintStore(pinia).records).toEqual([])
  expect(getDeviceSettingValue('voiceprint.records') ?? []).toEqual([])
})

it('removes the voiceprints when an earlier cleanup fails', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  seedDeviceSetting('voiceprint.records', [toStoredVoiceprint({ embedding: new Float32Array([1, 0]), seconds: 8 }, { id: 'voiceprint-1', label: '', createdAt: Date.now() })])
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  vi.spyOn(useDisplayModelsStore(pinia), 'resetDisplayModels').mockRejectedValue(new Error('Model storage unavailable'))

  await expect(maintenance.deleteAllData()).rejects.toThrow('Model storage unavailable')

  expect(getDeviceSettingValue('voiceprint.records') ?? []).toEqual([])
})

// ROOT CAUSE:
// Current voice values defined the schema. Fixed optional fields let backups cross different selections.
it.each([true, false])('restores speech voices independently of the destination selection (selected: %s)', async (selected) => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const speech = useSpeechStore(pinia)
  const voice = { id: 'backup-voice', name: 'Backup voice', provider: 'speech-noop', languages: [{ code: 'en', title: 'English' }], previewURL: '' }
  speech.activeSpeechVoice = selected ? voice : undefined
  const adapter = maintenance.createModuleSettingsExportAdapter()
  const file = new File([await adapter.encode(await adapter.read())], 'modules.json')
  speech.activeSpeechVoice = selected ? undefined : voice
  const importer = maintenance.createModuleSettingsImportAdapter()

  await importer.apply(await importer.validate(await importer.decode(file)))

  expect(speech.activeSpeechVoice).toEqual(selected ? voice : undefined)
})

// ROOT CAUSE:
// Pinia state omitted the computed exposure mode. The backup contract now captures it and restores its persisted setter.
it.each(['allow', 'deny'] as const)('preserves the Home Assistant %s policy through a backup', async (mode) => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const homeAssistant = useHomeAssistantStore(pinia)
  homeAssistant.enabled = true
  homeAssistant.exposureMode = mode
  homeAssistant.allowedEntities = ['light.living_room']
  homeAssistant.deniedEntities = ['lock.front_door']
  const adapter = maintenance.createModuleSettingsExportAdapter()
  const file = new File([await adapter.encode(await adapter.read())], 'modules.json')
  homeAssistant.resetState()
  const importer = maintenance.createModuleSettingsImportAdapter()

  await importer.apply(await importer.validate(await importer.decode(file)))

  expect(homeAssistant.exposureMode).toBe(mode)
  expect(homeAssistant.exposure).toEqual({ mode, entityIds: mode === 'allow' ? ['light.living_room'] : ['lock.front_door'] })
  expect(getDeviceSettingValue('home-assistant.exposure-mode')).toBe(mode)
  expect(homeAssistant.enabled).toBe(true)
})

it('backs up disabled memories and revisions without copying chat quotes into a settings file', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const memory = useMemoryStore(pinia)
  const source = { sessionId: 'fixture-session', messageId: 'first', task: true }
  const previous = { description: 'Deadline', body: 'Saturday', date: '2026-01-01', updatedAt: 1 }
  const current = { id: 'deadline', description: 'Deadline', body: 'Monday', persona: 'default', disabled: true, updatedAt: 2 }
  const entry = {
    ...current,
    mergedIds: ['old-deadline'],
    source: { ...source, messageId: 'second', quote: 'A private correction' },
    requestSource: { ...source, messageId: 'request', quote: 'A private request' },
    history: [{
      ...previous,
      source: { ...source, quote: 'A private note' },
      requestSource: { ...source, messageId: 'first-request', quote: 'A private earlier request' },
    }],
  }
  cleanups.push(() => memoryRepo.clear())
  await memory.restoreState({ enabled: true, entries: [entry] })

  const { blob, containsSensitiveInformation } = await exportData(maintenance.createModuleSettingsExportAdapter())
  expect(containsSensitiveInformation).toBe(true)
  expect(await blob.text()).not.toContain('A private')
  const importer = maintenance.createModuleSettingsImportAdapter()
  const settings = await importer.validate(await importer.decode(new File([blob], 'modules.json')))
  const unverified = await importer.validate({
    format: 'airi-module-settings',
    version: 1,
    data: { ...settings, memory: { enabled: true, entries: [entry] } },
  })
  expect(unverified.memory).toEqual(settings.memory)
  const active = {
    id: 'meeting',
    description: 'Meeting',
    body: 'Tuesday',
    updatedAt: 3,
    source: { ...source, messageId: 'meeting', quote: 'A private meeting' },
  }
  await memory.restoreState({ enabled: true, entries: [entry, active] })
  const rollback = importer.rollback!
  const snapshot = await rollback.capture(settings)
  await importer.apply(settings)
  expect(memory.allEntries).toEqual([entry])
  await importer.apply({ ...settings, memory: { enabled: true, entries: [] } })
  expect(memory.allEntries).toEqual([entry])
  await importer.apply({
    ...settings,
    memory: { enabled: true, entries: [{ id: current.id, persona: current.persona, ...previous }] },
  })
  expect(memory.entries).toEqual([])
  expect(memory.allEntries).toEqual([entry])
  await memory.resetState()
  expect(memory.allEntries).toEqual([entry])
  await rollback.restore(snapshot)
  expect(memory.allEntries).toEqual([entry, active])

  // A fresh device has no evidence for the message IDs or the earlier merged IDs in the file.
  await memoryRepo.clear()
  await memory.resetState()
  await importer.apply(settings)

  expect(memory.entries).toEqual([])
  expect(memory.allEntries).toEqual([{ ...current, history: [previous] }])
})

it('restores model thinking levels alongside paused memories and reads backups without levels', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const memory = useMemoryStore(pinia)
  const settings = useConsciousnessSettingsStore(pinia)
  cleanups.push(() => memoryRepo.clear())
  const entry = { id: 'meeting', description: 'Meeting', body: 'Monday', disabled: true, updatedAt: 2 }
  await memory.restoreState({ enabled: true, entries: [entry] })
  await settings.setReasoningLevel('fixture', 'model', 'high')
  const exporter = maintenance.createModuleSettingsExportAdapter()
  const file = new File([await exporter.encode(await exporter.read())], 'modules.json')
  const importer = maintenance.createModuleSettingsImportAdapter()
  await settings.resetState()
  await importData(importer, file)
  expect(settings.reasoningLevels).toEqual({ fixture: { model: 'high' } })
  expect(memory.disabledEntries).toEqual([entry])

  const data = await exporter.read()
  const { reasoning, temperatureEnabled, topPEnabled } = data.consciousnessSettings
  const earlier = await importer.validate({
    format: 'airi-module-settings',
    version: 1,
    data: { ...data, consciousnessSettings: { reasoning, temperatureEnabled, topPEnabled } },
  })
  await importer.apply(earlier)
  expect(settings.reasoningLevels).toEqual({})
  expect(settings.reasoning).toBe(reasoning)
  expect(memory.disabledEntries).toEqual([entry])
})

it('persists restored consciousness policies', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const settings = useConsciousnessSettingsStore(pinia)
  await settings.setReasoning(true)
  await settings.setTemperatureEnabled(true)
  await settings.setTopPEnabled(true)
  const exporter = maintenance.createModuleSettingsExportAdapter()
  const file = new File([await exporter.encode(await exporter.read())], 'modules.json')
  await settings.resetState()
  const importer = maintenance.createModuleSettingsImportAdapter()

  await importer.apply(await importer.validate(await importer.decode(file)))

  const reopened = useConsciousnessSettingsStore(createPinia())
  expect(reopened.reasoning).toBe(true)
  expect(reopened.temperatureEnabled).toBe(true)
  expect(reopened.topPEnabled).toBe(true)
})

it('restores previous module settings when applying an import fails', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const settings = useConsciousnessSettingsStore(pinia)
  await settings.setReasoning(true)
  await settings.setTemperatureEnabled(true)
  await settings.setTopPEnabled(true)

  const exporter = maintenance.createModuleSettingsExportAdapter()
  const target = await exporter.read()
  target.consciousnessSettings.reasoning = false
  target.consciousnessSettings.temperatureEnabled = false
  target.consciousnessSettings.topPEnabled = false
  const file = new File([await exporter.encode(target)], 'modules.json')
  const importer = maintenance.createModuleSettingsImportAdapter()
  vi.spyOn(settings, 'setTopPEnabled').mockRejectedValueOnce(new Error('Module setting apply failed'))

  await expect(importData(importer, file)).rejects.toThrow('Module setting apply failed')

  expect(settings.reasoning).toBe(true)
  expect(settings.temperatureEnabled).toBe(true)
  expect(settings.topPEnabled).toBe(true)
})

it.each(['discord', 'memory'] as const)('keeps active memories when %s persistence fails during import', async (failure) => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const memory = useMemoryStore(pinia)
  const current = { id: 'meeting', description: 'Meeting', body: 'Monday', updatedAt: 2 }
  const settings = useConsciousnessSettingsStore(pinia)
  await settings.setReasoningLevel('fixture', 'model', 'low')
  const older = { ...current, body: 'Friday', updatedAt: 1, disabled: true }
  cleanups.push(() => memoryRepo.clear())
  await memory.restoreState({ enabled: true, entries: [current] })
  const exporter = maintenance.createModuleSettingsExportAdapter()
  const target = await exporter.read()
  target.consciousnessSettings.reasoningLevels = { fixture: { model: 'high' } }
  target.memory = { enabled: false, entries: [older, { ...older, id: 'extra' }] }
  const file = new File([await exporter.encode(target)], 'modules.json')
  const error = new Error('Cannot save settings')
  if (failure === 'discord')
    vi.spyOn(useDiscordStore(pinia), 'saveSettings').mockImplementationOnce(() => { throw error })
  else
    vi.spyOn(documentSyncRepo, 'removeStates').mockRejectedValueOnce(error)

  await expect(importData(maintenance.createModuleSettingsImportAdapter(), file)).rejects.toThrow(error.message)
  expect(settings.reasoningLevels).toEqual({ fixture: { model: 'low' } })
  expect(memory.enabled).toBe(true)
  expect(memory.allEntries).toEqual([current])
  expect(await memoryRepo.list()).toEqual([current])
})

it('only rolls back unchanged writes after another edit and a permanent erasure', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const memory = useMemoryStore(pinia)
  const current = { id: 'meeting', persona: 'default', description: 'Meeting', body: 'Monday', updatedAt: 2 }
  const incoming = { ...current, body: 'Friday', updatedAt: 1 }
  cleanups.push(() => memoryRepo.clear())
  await memory.restoreState({ enabled: true, entries: [current, { ...current, id: 'erased' }] })
  const target = await maintenance.createModuleSettingsExportAdapter().read()
  target.memory = { enabled: true, entries: [incoming, { ...incoming, id: 'erased' }, { ...incoming, id: 'extra', disabled: true }] }
  const importer = maintenance.createModuleSettingsImportAdapter()
  const snapshot = await importer.rollback!.capture(target)
  await importer.apply(target)
  expect(memory.disabledEntries.map(entry => entry.id)).toEqual(['extra'])
  const edited = await memory.write({ id: current.id, description: 'Meeting', body: 'Tuesday' }, current.persona)
  expect(await memory.eraseConfirmed(['erased'], new Map([['erased', 1]]))).toBe(true)

  await importer.rollback!.restore(snapshot)
  expect(memory.allEntries).toEqual([edited])
  expect((await memoryRepo.readForSync()).erased.has('erased')).toBe(true)
})

it('uses the same fixed contract for export and import validation', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ voices: [], models: [] })))
  const { pinia, runtime, maintenance } = mountMaintenance(`maintenance:${crypto.randomUUID()}`, 'leader-only')
  await vi.waitFor(() => expect(runtime.isLeader()).toBe(true))
  const exporter = maintenance.createModuleSettingsExportAdapter()
  const importer = maintenance.createModuleSettingsImportAdapter()
  const data = await exporter.read()
  delete data.homeAssistant.exposureMode

  await expect(exporter.encode(data)).rejects.toThrow()
  await expect(importer.validate({ format: 'airi-module-settings', version: 1, data })).rejects.toThrow()

  useSpeechStore(pinia).pitch = Number.NaN

  await expect(exporter.encode(await exporter.read())).rejects.toThrow()
})
