import type { LeadershipMode, SyncedPiniaRuntime } from 'pinia-plugin-synced'
import type { App } from 'vue'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, isProxy, nextTick, reactive, toRaw } from 'vue'
import { createI18n } from 'vue-i18n'

import { useProviderConfigStore } from './config'
import { useProviderStore } from './provider'

const providerId = 'openai-audio-speech'

interface Renderer {
  app: App
  config: ReturnType<typeof useProviderConfigStore>
  pinia: ReturnType<typeof createPinia>
  provider: ReturnType<typeof useProviderStore>
  runtime: SyncedPiniaRuntime
}

describe('provider record creation across synchronized renderers', () => {
  const renderers: Renderer[] = []
  const onError = vi.fn()
  let leader: Renderer
  let follower: Renderer

  function createRenderer(namespace: string, leadership: LeadershipMode): Renderer {
    const pinia = createPinia()
    const runtime = createSyncedPiniaPlugin({ callTimeout: 1000, leadership, namespace, onError })
    pinia.use(runtime.plugin)
    let stores: Pick<Renderer, 'config' | 'provider'> | undefined
    const app = createApp({
      setup() {
        stores = { config: useProviderConfigStore(), provider: useProviderStore() }
        return () => null
      },
    })
    app
      .use(createI18n({ legacy: false, locale: 'en', messages: { en } }))
      .use(pinia)
      .mount(document.createElement('div'))
    if (!stores)
      throw new Error('Provider stores did not initialize')
    const renderer = { app, pinia, runtime, ...stores }
    renderers.push(renderer)
    return renderer
  }

  beforeEach(async () => {
    onError.mockReset()
    const namespace = `provider-record:${crypto.randomUUID()}`
    leader = createRenderer(namespace, 'leader-only')
    await expect.poll(() => leader.runtime.isLeader()).toBe(true)
    follower = createRenderer(namespace, 'follower-only')
    await expect.poll(() => follower.runtime.getLeaderId()).toBe(leader.runtime.participantId)
  })

  afterEach(() => {
    for (const renderer of renderers.splice(0)) {
      renderer.app.unmount()
      renderer.runtime.dispose()
      disposePinia(renderer.pinia)
    }
    vi.restoreAllMocks()
  })

  // https://github.com/moeru-ai/airi/issues/2447
  //
  // ROOT CAUSE:
  //
  // The page, its form, and its validation each create the record on mount.
  // Later calls returned the reactive proxy (`return current`), which the
  // plugin cannot clone.
  //
  // We fixed this by returning a plain copy.
  it('initializes a new provider from concurrent callers in both renderers (Issue #2447)', async () => {
    const results = await Promise.allSettled([
      leader.provider.initializeProvider(providerId),
      leader.provider.initializeProvider(providerId),
      follower.provider.initializeProvider(providerId),
      follower.provider.initializeProvider(providerId),
    ])

    expect(results.filter(result => result.status === 'rejected').map(result => String(result.reason))).toEqual([])
    expect(leader.config.getProvider(providerId)?.status).toBe('unconfigured')
    await expect.poll(() => follower.config.getProvider(providerId)?.definitionId).toBe(providerId)
    expect(onError).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/2447
  it('returns the existing record without a state proposal from the follower (Issue #2447)', async () => {
    const config = { apiKey: 'sk-test', voiceSettings: { speed: 1.2 } }
    await leader.config.ensureProvider(providerId, providerId, config)
    await expect.poll(() => follower.config.getProviderConfig(providerId)).toEqual(config)
    const traffic = vi.spyOn(BroadcastChannel.prototype, 'postMessage')

    // The second config must not replace the saved one.
    const results = await Promise.all([
      leader.config.ensureProvider(providerId, providerId, { apiKey: 'sk-other' }),
      follower.config.ensureProvider(providerId, providerId, { apiKey: 'sk-other' }),
      follower.config.ensureProvider(providerId, providerId, { apiKey: 'sk-other' }),
    ])
    await nextTick()

    expect(results.map(result => result.config)).toEqual([config, config, config])
    expect(leader.config.getProviderConfig(providerId)).toEqual(config)
    expect(follower.config.getProviderConfig(providerId)).toEqual(config)
    // The follower calls reached the channel, so an empty proposal list is a real result.
    expect(traffic.mock.calls.filter(([message]) => JSON.stringify(message).includes('ensureProvider'))).not.toHaveLength(0)
    expect(traffic.mock.calls.filter(([message]) => JSON.stringify(message).includes('replaceState'))).toHaveLength(0)
    expect(onError).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/2447
  it('stores a plain copy of a config that contains reactive objects (Issue #2447)', async () => {
    const voiceSettings = reactive({ speed: 1.2 })

    const created = await leader.config.ensureProvider(providerId, providerId, { voiceSettings })
    voiceSettings.speed = 2

    expect(created.config).toEqual({ voiceSettings: { speed: 1.2 } })
    const stored = toRaw(leader.config.getProviderConfig(providerId))
    expect(isProxy(stored.voiceSettings)).toBe(false)
    expect(stored).toEqual({ voiceSettings: { speed: 1.2 } })
  })
})
