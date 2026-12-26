import type { TranscriptionProvider } from '@proj-airi/provider-inference'
import type { LeadershipMode, SyncedPiniaRuntime } from 'pinia-plugin-synced'
import type { App } from 'vue'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { createI18n } from 'vue-i18n'

import { OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID } from '../../libs/providers/providers/official'
import { useFeatureFlagsStore } from '../feature-flags'
import { useProviderConfigStore } from './config'
import { useProviderStore } from './provider'

const syncedContexts: Array<{
  app: App
  pinia: ReturnType<typeof createPinia>
  runtime: SyncedPiniaRuntime
}> = []

function createSyncedContext(namespace: string, leadership: LeadershipMode) {
  const pinia = createPinia()
  const runtime = createSyncedPiniaPlugin({
    callTimeout: 1000,
    leadership,
    namespace,
  })
  pinia.use(runtime.plugin)
  let providerStore: ReturnType<typeof useProviderStore> | undefined
  let providerConfigStore: ReturnType<typeof useProviderConfigStore> | undefined
  const app = createApp({
    setup() {
      providerStore = useProviderStore()
      providerConfigStore = useProviderConfigStore()
      return () => null
    },
  })
  app
    .use(createI18n({ legacy: false, locale: 'en', messages: { en } }))
    .use(pinia)
    .mount(document.createElement('div'))
  if (!providerStore || !providerConfigStore)
    throw new Error('Provider stores did not initialize')

  syncedContexts.push({ app, pinia, runtime })
  return { pinia, providerConfigStore, providerStore, runtime }
}

const transcriptionProviderId = 'openai-compatible-audio-transcription'

async function createTranscriptionRenderers() {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
    throw new TypeError('Test backend is offline')
  }))

  const namespace = `provider-instance:${crypto.randomUUID()}`
  const leader = createSyncedContext(namespace, 'leader-only')
  await expect.poll(() => leader.runtime.isLeader()).toBe(true)

  const follower = createSyncedContext(namespace, 'follower-only')
  await expect.poll(() => follower.runtime.getLeaderId()).toBe(leader.runtime.participantId)

  const config = { baseUrl: 'https://example.org/v1/', apiKey: 'test' }
  await leader.providerStore.initializeProvider(transcriptionProviderId)
  await leader.providerConfigStore.updateProviderConfig(transcriptionProviderId, config, 'configured')
  await expect.poll(() => follower.providerConfigStore.getProviderConfig(transcriptionProviderId)).toMatchObject(config)

  return { leader, follower }
}

describe('provider model catalog synchronization', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    for (const context of syncedContexts.splice(0)) {
      context.app.unmount()
      context.runtime.dispose()
      disposePinia(context.pinia)
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  // ROOT CAUSE:
  //
  // The picker used the live catalog whenever the provider offered one.
  // Coding Plan now uses the built-in list until Cloud grants discovery access.
  it.each([false, true])('gates Coding Plan model discovery with Cloud rollout enabled=%s', async (enabled) => {
    const providerId = 'volcengine-coding-plan'
    const catalogUrl = 'https://example.com/api/coding/v3/models'
    const modelRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.origin)
      if (url.pathname.endsWith('/v1/feature-flags')) {
        return Response.json({
          flags: enabled ? [{ key: 'volcengine-coding-plan-model-discovery', mode: 'cloud-controlled', source: 'global' }] : [],
        })
      }
      if (url.href === catalogUrl) {
        modelRequests.push(url.href)
        return Response.json({ data: [{ id: 'example-model' }] })
      }
      throw new TypeError('Test backend is offline')
    }))

    const { pinia, providerConfigStore, providerStore, runtime } = createSyncedContext(`coding-plan-catalog:${crypto.randomUUID()}`, 'leader-only')
    await expect.poll(() => runtime.isLeader()).toBe(true)
    await useFeatureFlagsStore(pinia).refresh()
    await providerStore.initializeProvider(providerId)
    await providerConfigStore.updateProviderConfig(providerId, {
      apiKey: 'test',
      baseUrl: 'https://example.com/api/coding/v3',
    }, 'configured')

    const { models } = await providerStore.fetchModelsForProvider(providerId)
    const modelIds = models.map(model => model.id)

    expect(modelIds).toContain('volcengine-coding-plan/ark-code-latest')
    expect(modelRequests).toEqual(enabled ? [catalogUrl] : [])
    expect(modelIds.includes('volcengine-coding-plan/example-model')).toBe(enabled)
  })

  // https://github.com/moeru-ai/airi/pull/2477#discussion_r4000309837
  // ROOT CAUSE:
  //
  // A follower patch used to send its full stale store as a state proposal.
  // Route the changed fields to the leader so other configuration stays authoritative.
  it('routes partial config updates through the leader without state proposals (PR #2477)', async () => {
    const { leader, follower } = await createTranscriptionRenderers()
    const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')
    await follower.providerConfigStore.patchProviderConfig(transcriptionProviderId, { api: 'responses' })
    await expect.poll(() => leader.providerConfigStore.getProviderConfig(transcriptionProviderId)?.api).toBe('responses')
    await expect.poll(() => follower.providerConfigStore.getProviderConfig(transcriptionProviderId)?.api).toBe('responses')
    expect(leader.providerConfigStore.getProviderConfig(transcriptionProviderId)?.apiKey).toBe('test')
    expect(traffic).toHaveBeenCalledWith(expect.objectContaining({ name: 'onCall', rest: expect.arrayContaining(['invokeAction', expect.objectContaining({ actionName: 'patchProviderConfig' })]) }))
    expect(traffic).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'onCall', rest: expect.arrayContaining(['replaceState']) }))
    await expect(follower.providerConfigStore.patchProviderConfig('missing', { api: 'responses' })).resolves.toBe(false)
    expect(leader.providerConfigStore.getProvider('missing')).toBeUndefined()
  })

  it('disposes the caller renderer instance without disposing the leader instance', async () => {
    const { leader, follower } = await createTranscriptionRenderers()
    const leaderInstance = await leader.providerStore.getProviderInstance(transcriptionProviderId)
    const followerInstance = await follower.providerStore.getProviderInstance(transcriptionProviderId)

    // ROOT CAUSE:
    //
    // Hearing saves configuration through the leader, then disposes its Provider.
    // Disposal also ran on the leader, leaving the settings renderer cache intact.
    // Instance creation and disposal must belong to the same renderer.
    await follower.providerStore.disposeProviderInstance(transcriptionProviderId)

    const nextFollowerInstance = await follower.providerStore.getProviderInstance(transcriptionProviderId)
    const nextLeaderInstance = await leader.providerStore.getProviderInstance(transcriptionProviderId)
    expect(nextFollowerInstance).not.toBe(followerInstance)
    expect(nextLeaderInstance).toBe(leaderInstance)
  })

  it('replaces a cached instance after a configuration snapshot without proposing state', async () => {
    const { leader, follower } = await createTranscriptionRenderers()
    const before = await follower.providerStore.getProviderInstance(transcriptionProviderId)
    const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

    // A settings window can create an instance before the leader snapshot arrives.
    // The next request must use the snapshot instead of that earlier configuration.
    const config = { baseUrl: 'https://example.com/v1/', apiKey: 'test' }
    await leader.providerConfigStore.updateProviderConfig(transcriptionProviderId, config, 'configured')
    await expect.poll(() => follower.providerConfigStore.getProviderConfig(transcriptionProviderId)).toMatchObject(config)

    const after = await follower.providerStore.getProviderInstance<TranscriptionProvider>(transcriptionProviderId)
    const reused = await follower.providerStore.getProviderInstance(transcriptionProviderId)
    expect(after).not.toBe(before)

    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : String(input))
      throw new TypeError('Test backend is offline')
    }))
    await expect(after.transcription('whisper-1')({ audio: new Blob(['x']) })).rejects.toThrow()
    expect(urls.some(url => url.startsWith(`${config.baseUrl}audio/transcriptions`))).toBe(true)

    expect(reused).toBe(after)
    expect(traffic).not.toHaveBeenCalledWith(expect.objectContaining({
      name: 'onCall',
      rest: expect.arrayContaining(['replaceState']),
    }))
  })

  // https://github.com/moeru-ai/airi/pull/2440#discussion_r3912226716
  // ROOT CAUSE:
  //
  // The streaming provider stored server availability and its default model
  // in module-local variables. A follower-only settings window routed model
  // discovery to the leader, then read its own unchanged local variables.
  //
  // Before: the leader returned only the models and kept the other catalog
  // fields in its renderer.
  //
  // We fixed this by returning one serializable model catalog from the action.
  // The follower receives the models, availability, and default model together.
  it('returns streaming catalog metadata to a follower-only renderer', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      available: true,
      default: 'volcengine/seed-tts-2.0',
      models: [
        { id: 'volcengine/seed-tts-2.0', name: 'Seed TTS 2.0' },
      ],
    }))
    vi.stubGlobal('fetch', fetchMock)

    const namespace = `provider-model-catalog:${crypto.randomUUID()}`
    const leaderContext = createSyncedContext(namespace, 'leader-only')
    await vi.waitFor(() => expect(leaderContext.runtime.isLeader()).toBe(true))

    const followerContext = createSyncedContext(namespace, 'follower-only')
    await vi.waitFor(() => expect(followerContext.runtime.getLeaderId()).toBe(leaderContext.runtime.participantId))

    await followerContext.providerStore.initializeProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
    const catalog = await followerContext.providerStore.fetchModelsForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)

    expect(catalog).toEqual({
      available: true,
      defaultModel: 'volcengine/seed-tts-2.0',
      models: [
        expect.objectContaining({
          id: 'volcengine/seed-tts-2.0',
          name: 'Seed TTS 2.0',
          provider: OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
        }),
      ],
    })
    await vi.waitFor(() => expect(followerContext.providerStore.getDefaultModelForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)).toBe('volcengine/seed-tts-2.0'))

    // https://github.com/moeru-ai/airi/pull/2445#discussion_r3913843853
    // ROOT CAUSE:
    //
    // A function returned from a Pinia setup store becomes an action. The
    // default-model lookup was a pure read, but it still ran action hooks.
    //
    // Before: getDefaultModelForProvider was a returned store function.
    //
    // We fixed this by exposing the parameterized lookup as a computed getter.
    const actionNames: string[] = []
    followerContext.providerStore.$onAction(({ name }) => actionNames.push(name))

    expect(followerContext.providerStore.getDefaultModelForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)).toBe('volcengine/seed-tts-2.0')
    expect(actionNames).not.toContain('getDefaultModelForProvider')
  })

  // ROOT CAUSE:
  //
  // The store copied a fixed list of model fields and dropped the price multiplier,
  // so the speech page could not show the localized price of a 5x model.
  //
  // We fixed this by keeping `costMultiplier` in both model normalizers.
  it('keeps the price multiplier of official speech models in the store', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      default: null,
      models: [{ id: 'fish', name: 'Fish', description: 'Faster first audio', costMultiplier: 5 }],
    })))

    const context = createSyncedContext(`provider-model-catalog:${crypto.randomUUID()}`, 'leader-only')
    await vi.waitFor(() => expect(context.runtime.isLeader()).toBe(true))

    await context.providerStore.initializeProvider(OFFICIAL_SPEECH_PROVIDER_ID)
    await context.providerStore.fetchModelsForProvider(OFFICIAL_SPEECH_PROVIDER_ID)

    expect(context.providerStore.getModelsForProvider(OFFICIAL_SPEECH_PROVIDER_ID)).toEqual([
      expect.objectContaining({ id: 'fish', description: 'Faster first audio', costMultiplier: 5 }),
    ])
  })

  // https://github.com/moeru-ai/airi/pull/2440#discussion_r3912911639
  // ROOT CAUSE:
  //
  // The settings renderer wrote the discovered default into its follower
  // snapshot. The resulting full-state proposal could overwrite newer leader
  // state, and the write was skipped when that snapshot arrived late.
  //
  // Before: mutate providerConfig.model in the follower page.
  //
  // We fixed this by routing model updates to awaited leader-owned actions.
  it('applies defaults through the leader without replacing a user selection', async () => {
    const namespace = `provider-model-default:${crypto.randomUUID()}`
    const leaderContext = createSyncedContext(namespace, 'leader-only')
    await vi.waitFor(() => expect(leaderContext.runtime.isLeader()).toBe(true))

    const followerContext = createSyncedContext(namespace, 'follower-only')
    await vi.waitFor(() => expect(followerContext.runtime.getLeaderId()).toBe(leaderContext.runtime.participantId))

    await followerContext.providerStore.initializeProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
    await followerContext.providerConfigStore.setProviderModelIfUnset(
      OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
      'volcengine/seed-tts-2.0',
    )
    await vi.waitFor(() => expect(followerContext.providerConfigStore.getProviderConfig(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)?.model).toBe('volcengine/seed-tts-2.0'))

    await leaderContext.providerConfigStore.setProviderModel(
      OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
      'volcengine/seed-tts-1.0',
    )
    await followerContext.providerConfigStore.setProviderModelIfUnset(
      OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
      'volcengine/seed-tts-2.0',
    )

    expect(leaderContext.providerConfigStore.getProviderConfig(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)?.model).toBe('volcengine/seed-tts-1.0')
    await vi.waitFor(() => expect(followerContext.providerConfigStore.getProviderConfig(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)?.model).toBe('volcengine/seed-tts-1.0'))
  })
})
