import type { LeadershipMode, SyncedPiniaRuntime } from 'pinia-plugin-synced'

import type { VisionInferenceRecord } from './activity'

import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'

import { useVisionActivityStore } from './activity'
import { useVisionProcessingStore } from './processing-store'
import { holdScreenWindow, useScreenContextStore, watchScreenWindow } from './screen-context'

const contexts: { pinia: ReturnType<typeof createPinia>, runtime: SyncedPiniaRuntime }[] = []

/** Stands in for one Electron renderer: its own Pinia, joined to a shared namespace. */
function createWindow(namespace: string, leadership: LeadershipMode) {
  const pinia = createPinia()
  const runtime = createSyncedPiniaPlugin({ callTimeout: 1000, leadership, namespace })
  pinia.use(runtime.plugin)
  createApp({}).use(pinia)
  contexts.push({ pinia, runtime })
  return { pinia, runtime }
}

/** Creates the stage window as leader, then the devtools and settings windows as followers. */
async function createWindows() {
  const namespace = `vision-activity-${Math.random().toString(36).slice(2)}`

  const stageWindow = createWindow(namespace, 'leader-only')
  await vi.waitFor(() => expect(stageWindow.runtime.isLeader()).toBe(true))
  setActivePinia(stageWindow.pinia)
  const stage = useVisionActivityStore()

  const devtoolsWindow = createWindow(namespace, 'follower-only')
  setActivePinia(devtoolsWindow.pinia)
  const devtoolsProcessing = useVisionProcessingStore()
  const devtools = useVisionActivityStore()

  const settingsWindow = createWindow(namespace, 'follower-only')
  setActivePinia(settingsWindow.pinia)
  const settings = useVisionActivityStore()

  for (const follower of [devtoolsWindow, settingsWindow])
    await vi.waitFor(() => expect(follower.runtime.getLeaderId()).toBe(stageWindow.runtime.participantId))

  return { stage, devtools, devtoolsProcessing, settings, stageWindow, settingsWindow }
}

function inference(at: number, error?: string): VisionInferenceRecord {
  return { at, provider: 'apple-vision', model: 'system', durationMs: 900, ...(error ? { error } : { text: 'A red square.' }) }
}

afterEach(() => {
  for (const context of contexts.splice(0)) {
    context.runtime.dispose()
    disposePinia(context.pinia)
  }
})

describe('vision activity', () => {
  it('clears a description even if the capture window disappears without sending stop', async () => {
    // Closing Electron Settings can destroy the renderer before its last synchronized action reaches the stage.
    const { stageWindow, settingsWindow } = await createWindows()
    const stage = useScreenContextStore(stageWindow.pinia)
    const settings = useScreenContextStore(settingsWindow.pinia)
    const unwatch = watchScreenWindow(stage, stageWindow.runtime)
    const controller = new AbortController()
    const id = crypto.randomUUID()
    try {
      await holdScreenWindow(id, controller.signal)
      await settings.begin({ id, sessionId: 'session', userId: 'account' })
      await settings.publish(id, 'A mine', Date.now())
      await vi.waitFor(() => expect(stage.current?.text).toBe('A mine'))
      controller.abort()
      await vi.waitFor(() => expect(stage.current).toBeNull())
      await vi.waitFor(() => expect(settings.current).toBeNull())
    }
    finally {
      controller.abort()
      unwatch()
    }
  })

  it('stops a settings capture when a chat window selects a new conversation', async () => {
    // The settings window keeps its own selection. Switching the stage used to leave its paid timer running.
    const { stageWindow, settingsWindow } = await createWindows()
    const stage = useScreenContextStore(stageWindow.pinia)
    const settings = useScreenContextStore(settingsWindow.pinia)
    const owner = { id: 'view', userId: 'account', sessionId: 'first' }
    await settings.begin(owner)
    await settings.publish(owner.id, 'A train', Date.now())
    await vi.waitFor(() => expect(settings.current?.text).toBe('A train'))
    await stage.selectSession('account', 'next')
    await vi.waitFor(() => expect(settings.current).toBeNull())
    expect(settings.destination).toEqual({ userId: 'account', sessionId: 'next' })
    expect(await settings.publish(owner.id, 'Late response', Date.now())).toBe(false)
    expect(await settings.begin(owner)).toBe(false)
    expect(await settings.begin({ ...owner, id: 'next-view', sessionId: 'next' })).toBe(true)
    await stage.forgetUser('another')
    expect(stage.current?.id).toBe('next-view')
    await stage.forgetUser('account')
    await vi.waitFor(() => expect(settings.current).toBeNull())
    expect(settings.destination).toBeNull()
  })

  it('routes a screen description and its removal from settings to the chat window', async () => {
    const { stageWindow, settingsWindow } = await createWindows()
    const stage = useScreenContextStore(stageWindow.pinia)
    const settings = useScreenContextStore(settingsWindow.pinia)
    let settingsActions = 0
    settings.$onAction(() => settingsActions++)
    await settings.begin({ id: 'view', userId: 'account', sessionId: 'session' })
    await settings.publish('view', 'A train', Date.now())
    await vi.waitFor(() => expect(stage.current?.text).toBe('A train'))
    await vi.waitFor(() => expect(settings.current?.text).toBe('A train'))
    const localActions = settingsActions
    await stage.stop('view')
    await vi.waitFor(() => expect(settings.current).toBeNull())
    expect(settingsActions).toBe(localActions)
    expect(await settings.publish('view', 'Cancelled', Date.now())).toBe(false)
    expect(stage.current).toBeNull()
  })

  it('shows the devtools captures and the stage inferences on the settings page', async () => {
    // ROOT CAUSE:
    //
    // The settings page read the processing store of its own window. The ticker
    // runs in the devtools window, so the page always showed no captures.
    //
    // We fixed this by keeping the counts in a synchronized store.
    const { stage, devtoolsProcessing, settings } = await createWindows()

    devtoolsProcessing.startTicker(() => ({ capturedAt: 1_000, contextUpdates: 1 }))
    await stage.recordInference(inference(2_000, 'Model unavailable'))

    await vi.waitFor(() => expect(settings).toMatchObject({
      captureCount: 1,
      contextUpdateCount: 1,
      inferenceCount: 1,
      failedInferenceCount: 1,
    }))
    devtoolsProcessing.stopTicker()
  })

  it('keeps every count when the devtools and stage windows write at once', async () => {
    // ROOT CAUSE:
    //
    // A follower wrote the store directly and proposed its whole snapshot. A
    // snapshot taken before a concurrent leader write replaced the newer count.
    //
    // We fixed this by applying every write as a leader action.
    const { stage, devtools, settings } = await createWindows()

    await Promise.all([
      ...Array.from({ length: 20 }, (_, index) => devtools.recordCapture(index)),
      ...Array.from({ length: 20 }, (_, index) => stage.recordInference(inference(index, index % 2 ? 'Model unavailable' : undefined))),
    ])

    for (const window of [stage, devtools, settings]) {
      await vi.waitFor(() => expect(window).toMatchObject({
        captureCount: 20,
        inferenceCount: 20,
        failedInferenceCount: 10,
      }))
    }
  })

  it('takes a leader snapshot without proposing one back', async () => {
    const { stage, settings } = await createWindows()
    let stageMutations = 0
    let settingsActions = 0
    stage.$subscribe(() => stageMutations++, { flush: 'sync' })
    settings.$onAction(() => settingsActions++)

    await stage.recordCapture(1_000)
    const localMutations = stageMutations
    await vi.waitFor(() => expect(settings.captureCount).toBe(1))
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(stageMutations).toBe(localMutations)
    expect(settingsActions).toBe(0)
  })
})
