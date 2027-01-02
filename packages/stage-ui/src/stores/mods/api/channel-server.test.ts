import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

const serverSdkMocks = vi.hoisted(() => {
  class MockClient {
    static instances: MockClient[] = []

    readonly listeners = new Map<string, Set<(event: any) => void | Promise<void>>>()
    readonly sent: any[] = []
    // Mirrors better-ws: `module:authenticated` arrives while `preparing`, and
    // `send()` refuses with `false` until the transport reaches `ready`.
    status: 'preparing' | 'ready' | 'closed' = 'preparing'

    get isReady() {
      return this.status === 'ready'
    }

    constructor(public readonly options: Record<string, any>) {
      MockClient.instances.push(this)
    }

    onEvent(type: string, callback: (event: any) => void | Promise<void>) {
      let callbacks = this.listeners.get(type)
      if (!callbacks) {
        callbacks = new Set()
        this.listeners.set(type, callbacks)
      }

      callbacks.add(callback)

      return () => {
        this.offEvent(type, callback)
      }
    }

    offEvent(type: string, callback?: (event: any) => void | Promise<void>) {
      const callbacks = this.listeners.get(type)
      if (!callbacks) {
        return
      }

      if (callback) {
        callbacks.delete(callback)
        if (!callbacks.size) {
          this.listeners.delete(type)
        }
        return
      }

      this.listeners.delete(type)
    }

    send(event: any) {
      if (!this.isReady)
        return false

      this.sent.push(event)
      return true
    }

    close(code?: number, reason?: string) {
      this.status = 'closed'
      this.options.onClose?.(code, reason)
    }

    emit(type: string, data: any) {
      const event = { type, data }
      for (const callback of this.listeners.get(type) ?? []) {
        void callback(event)
      }
    }

    simulateAuthenticated() {
      this.emit('module:authenticated', { authenticated: true })
    }

    simulateTransientDisconnect() {
      this.status = 'closed'
      this.options.onClose?.(1005, '')
    }

    simulateClose(code?: number, reason?: string) {
      this.status = 'closed'
      this.options.onClose?.(code, reason)
    }

    simulateReady() {
      this.status = 'ready'
      this.options.onReady?.()
    }

    simulateError(error: unknown) {
      this.options.onError?.(error)
    }

    simulateStateChange(previousStatus: string, status: string) {
      this.options.onStateChange?.({ previousStatus, status })
    }
  }

  return {
    MockClient,
  }
})

vi.mock('@proj-airi/server-sdk', () => ({
  Client: serverSdkMocks.MockClient,
  WebSocketEventSource: {
    StageTamagotchi: 'proj-airi:stage-tamagotchi',
    StageWeb: 'proj-airi:stage-web',
  },
}))

vi.mock('@proj-airi/stage-shared', () => ({
  isStageTamagotchi: () => true,
  isStageWeb: () => false,
}))

vi.mock('@vueuse/core', async () => {
  const { ref } = await import('vue')

  return {
    useLocalStorage: (_key: string, initialValue: string) => ref(initialValue),
  }
})

vi.mock('../../../devtools/websocket-inspector', () => ({
  useWebSocketInspectorStore: () => ({
    add: vi.fn(),
  }),
}))

const { useModsServerChannelStore } = await import('./channel-server')

describe('channel-server store reconnect', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    serverSdkMocks.MockClient.instances.length = 0
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  // Regression coverage for https://github.com/moeru-ai/airi/issues/1545
  it('issue #1545: restores connected state and flushes queued sends when the client reports ready after a reconnect', async () => {
    const store = useModsServerChannelStore()

    store.send({
      type: 'ui:configure',
      data: { moduleName: 'before-init', config: {} },
    })

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances.at(-1)!

    client.simulateAuthenticated()
    await initializePromise

    // Authenticated lands in the prepare phase: the transport refuses sends, so
    // the queued event must survive until ready (#2305).
    expect(store.connected).toBe(true)
    expect(store.pendingSendCount).toBe(1)
    expect(client.sent).toEqual([])

    client.simulateReady()

    expect(store.pendingSendCount).toBe(0)
    expect(client.sent).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'ui:configure',
        data: { moduleName: 'before-init', config: {} },
      }),
    ]))

    client.simulateTransientDisconnect()

    expect(store.connected).toBe(false)

    store.send({
      type: 'ui:configure',
      data: { moduleName: 'queued-during-disconnect', config: {} },
    })

    expect(store.pendingSendCount).toBe(1)

    client.simulateReady()

    expect(store.connected).toBe(true)
    expect(store.pendingSendCount).toBe(0)
    expect(client.sent).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'ui:configure',
        data: { moduleName: 'queued-during-disconnect', config: {} },
      }),
    ]))
  })

  it('lists the connected modules that take commands, without the stage windows', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances.at(-1)!
    client.simulateAuthenticated()
    await initializePromise
    expect(store.commandModules).toEqual([])

    const game = { name: 'minecraft-bot', identity: { kind: 'plugin', id: 'minecraft-bot-1' } }
    client.options.onAnyMessage({ type: 'registry:modules:sync', data: { modules: [
      { name: 'proj-airi:stage-web', identity: { kind: 'plugin', id: 'stage-web-1' } },
      game,
    ] } })
    expect(store.commandModules).toEqual([game])

    client.simulateTransientDisconnect()
    expect(store.commandModules).toEqual([])

    client.simulateReady()
    client.options.onAnyMessage({ type: 'registry:modules:sync', data: { modules: [] } })
    expect(store.commandModules).toEqual([])
  })

  it('uses explicit heartbeat settings to avoid client/server timeout mismatch', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances[0]

    client.simulateAuthenticated()
    await initializePromise

    expect(client.options.heartbeat).toEqual({
      readTimeout: 60_000,
      pingInterval: 20_000,
    })
  })

  // https://github.com/moeru-ai/airi/issues/2305
  // ROOT CAUSE:
  //
  // `module:authenticated` arrives while the transport is `preparing`.
  // `Client.send()` returns false until `ready`, so the registration was dropped.
  //
  // await ensureConnected()
  // registerConsumers()
  //
  // We fixed this with `onReady(callback)`, and `send()` now queues refused events.
  it('runs onReady callbacks on each ready but not at authenticated for Issue #2305', async () => {
    const store = useModsServerChannelStore()
    const onReady = vi.fn()
    store.onReady(onReady)

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances[0]

    client.simulateAuthenticated()
    await initializePromise
    expect(onReady).toHaveBeenCalledTimes(0)

    client.simulateReady()
    expect(onReady).toHaveBeenCalledTimes(1)

    client.simulateTransientDisconnect()
    client.simulateReady()
    expect(onReady).toHaveBeenCalledTimes(2)
  })

  it('runs an onReady callback immediately when subscribed on a ready transport, and stops after unsubscribe', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances[0]
    client.simulateAuthenticated()
    await initializePromise
    client.simulateReady()

    const onReady = vi.fn()
    const stop = store.onReady(onReady)
    expect(onReady).toHaveBeenCalledTimes(1)

    stop()
    client.simulateTransientDisconnect()
    client.simulateReady()
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it('runs onReady callbacks for a connection replaced after the auth token changes', async () => {
    const store = useModsServerChannelStore()
    const onReady = vi.fn()
    store.onReady(onReady)

    const initializePromise = store.initialize({ token: 'secret' })
    const firstClient = serverSdkMocks.MockClient.instances[0]
    firstClient.simulateAuthenticated()
    await initializePromise
    firstClient.simulateReady()
    expect(onReady).toHaveBeenCalledTimes(1)

    store.websocketAuthToken = 'rotated'
    await nextTick()

    const replacementClient = serverSdkMocks.MockClient.instances.at(-1)!
    expect(replacementClient).not.toBe(firstClient)
    replacementClient.simulateAuthenticated()
    replacementClient.simulateReady()
    expect(onReady).toHaveBeenCalledTimes(2)
  })

  it('continues invoking remaining onReady callbacks when one throws', async () => {
    const store = useModsServerChannelStore()
    const successfulCallback = vi.fn()
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    store.onReady(() => {
      throw new Error('boom')
    })
    store.onReady(successfulCallback)

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances[0]

    client.simulateAuthenticated()
    await initializePromise
    client.simulateReady()

    expect(successfulCallback).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)

    consoleErrorSpy.mockRestore()
  })

  it('allows initialize retry after first handshake close before any successful connection', async () => {
    const store = useModsServerChannelStore()

    const firstInitializePromise = store.initialize({ token: 'invalid-token' })
    const firstClient = serverSdkMocks.MockClient.instances[0]

    firstClient.simulateClose(1008, 'invalid token')

    const secondInitializePromise = store.initialize({ token: 'valid-token' })
    const secondClient = serverSdkMocks.MockClient.instances[1]

    expect(secondInitializePromise).not.toBe(firstInitializePromise)
    expect(secondClient).toBeDefined()

    secondClient.simulateAuthenticated()
    await secondInitializePromise

    expect(store.connected).toBe(true)
  })

  // ROOT CAUSE:
  //
  // Auxiliary Electron renderers can register a listener before App.vue has
  // loaded the server token. The first anonymous initialize call held the
  // single-flight lock, so the later explicit-token call reused the anonymous
  // promise and the server rejected every retry.
  //
  // We fixed this by replacing an in-flight client when the requested
  // connection URL or token changes.
  it('replaces an anonymous in-flight initialization when explicit credentials arrive', async () => {
    const store = useModsServerChannelStore()

    const anonymousInitialize = store.initialize()
    const anonymousClient = serverSdkMocks.MockClient.instances[0]
    const authenticatedInitialize = store.initialize({ token: 'secret' })
    const authenticatedClient = serverSdkMocks.MockClient.instances[1]

    expect(anonymousClient.options.token).toBeUndefined()
    expect(authenticatedInitialize).not.toBe(anonymousInitialize)
    expect(authenticatedClient.options.token).toBe('secret')

    authenticatedClient.simulateAuthenticated()
    await authenticatedInitialize

    expect(store.connected).toBe(true)
  })

  it('allows initialize retry when sdk enters failed after a previous successful connection', async () => {
    const store = useModsServerChannelStore()

    const firstInitializePromise = store.initialize({ token: 'secret' })
    const firstClient = serverSdkMocks.MockClient.instances[0]

    firstClient.simulateAuthenticated()
    await firstInitializePromise

    firstClient.simulateStateChange('reconnecting', 'failed')

    const secondInitializePromise = store.initialize({ token: 'secret-rotated' })
    const secondClient = serverSdkMocks.MockClient.instances[1]

    expect(secondInitializePromise).not.toBe(firstInitializePromise)
    expect(secondClient).toBeDefined()

    secondClient.simulateAuthenticated()
    await secondInitializePromise

    expect(store.connected).toBe(true)
  })

  it('keeps the initialize lock on recoverable onError so auto-reconnect does not spawn a second client', () => {
    const store = useModsServerChannelStore()
    const consoleDebugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})

    const firstInitializePromise = store.initialize({ token: 'secret' })
    const firstClient = serverSdkMocks.MockClient.instances[0]

    firstClient.simulateError(new Error('temporary websocket glitch'))

    const secondInitializePromise = store.initialize({ token: 'secret' })

    expect(secondInitializePromise).toBeInstanceOf(Promise)
    expect(firstInitializePromise).toBeInstanceOf(Promise)
    expect(serverSdkMocks.MockClient.instances).toHaveLength(1)

    consoleDebugSpy.mockRestore()
  })

  it('does not flush queued events on reconnect authenticated before ready', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances[0]

    client.simulateAuthenticated()
    await initializePromise
    client.simulateReady()

    client.simulateTransientDisconnect()

    store.send({
      type: 'ui:configure',
      data: { moduleName: 'reconnect-authenticated-queued', config: {} },
    })

    expect(store.pendingSendCount).toBe(1)

    client.simulateAuthenticated()

    expect(store.connected).toBe(false)
    expect(store.pendingSendCount).toBe(1)

    client.simulateReady()

    expect(store.connected).toBe(true)
    expect(store.pendingSendCount).toBe(0)
    expect(client.sent).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'ui:configure',
        data: { moduleName: 'reconnect-authenticated-queued', config: {} },
      }),
    ]))
  })

  // https://github.com/moeru-ai/airi/issues/2305
  it('queues a send that the preparing transport refuses and delivers it on ready for Issue #2305', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const client = serverSdkMocks.MockClient.instances[0]

    client.simulateAuthenticated()
    await initializePromise

    store.send({
      type: 'module:consumer:register',
      data: { event: 'input:text', mode: 'consumer-group', group: 'chat-ingestion' },
    })

    expect(client.sent).toEqual([])
    expect(store.pendingSendCount).toBe(1)

    client.simulateReady()

    expect(store.pendingSendCount).toBe(0)
    expect(client.sent).toEqual([
      expect.objectContaining({
        type: 'module:consumer:register',
        data: expect.objectContaining({ event: 'input:text' }),
      }),
    ])
  })

  // https://github.com/moeru-ai/airi/issues/2305
  it('delivers events refused while preparing on the connection that replaces it for Issue #2305', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const firstClient = serverSdkMocks.MockClient.instances[0]
    firstClient.simulateAuthenticated()
    await initializePromise

    store.send({
      type: 'module:consumer:register',
      data: { event: 'input:text', mode: 'consumer-group', group: 'chat-ingestion' },
    })

    // The token changes before the first transport is ready. `dispose()` flushes
    // into the transport that is still preparing, and it refuses the event.
    store.websocketAuthToken = 'rotated'
    await nextTick()

    expect(firstClient.sent).toEqual([])
    expect(store.pendingSendCount).toBe(1)

    const replacementClient = serverSdkMocks.MockClient.instances.at(-1)!
    replacementClient.simulateAuthenticated()
    replacementClient.simulateReady()

    expect(store.pendingSendCount).toBe(0)
    expect(replacementClient.sent).toEqual([
      expect.objectContaining({
        type: 'module:consumer:register',
        data: expect.objectContaining({ event: 'input:text' }),
      }),
    ])
  })

  it('does not reconnect while the url scheme is not valid', async () => {
    const store = useModsServerChannelStore()

    const initializePromise = store.initialize({ token: 'secret' })
    const firstClient = serverSdkMocks.MockClient.instances[0]

    firstClient.simulateAuthenticated()
    await initializePromise

    store.websocketUrl = 'wss:'
    await nextTick()

    expect(serverSdkMocks.MockClient.instances).toHaveLength(1)

    store.websocketUrl = 'wss://192.168.123.112:6121/ws'
    await nextTick()

    expect(serverSdkMocks.MockClient.instances).toHaveLength(2)
  })

  it('uses the persisted websocket auth token when initialize does not receive an explicit token', async () => {
    const store = useModsServerChannelStore()
    store.websocketAuthToken = 'persisted-secret'

    const initializePromise = store.initialize()
    const client = serverSdkMocks.MockClient.instances[0]

    expect(client.options.token).toBe('persisted-secret')

    client.simulateAuthenticated()
    await initializePromise
  })

  it('reconnects when the persisted websocket auth token changes', async () => {
    const store = useModsServerChannelStore()
    store.websocketAuthToken = 'initial-secret'

    const initializePromise = store.initialize()
    const firstClient = serverSdkMocks.MockClient.instances[0]

    firstClient.simulateAuthenticated()
    await initializePromise

    store.websocketAuthToken = 'rotated-secret'
    await nextTick()

    expect(serverSdkMocks.MockClient.instances.length).toBeGreaterThan(1)
    expect(serverSdkMocks.MockClient.instances.at(-1)?.options.token).toBe('rotated-secret')
  })
})
