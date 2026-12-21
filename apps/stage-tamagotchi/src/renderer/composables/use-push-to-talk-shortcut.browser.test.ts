import type { createContext } from '@moeru/eventa'
import type { ShortcutBinding, ShortcutRegistrationResult } from '@proj-airi/stage-shared/global-shortcut'

import type { ElectronWindowLifecycleState } from '../../shared/eventa'

import { defineInvokeHandler } from '@moeru/eventa'
import { createContext as createBroadcastChannelContext } from '@moeru/eventa/adapters/broadcast-channel'
import { useChatSessionStore } from '@proj-airi/stage-ui/stores/chat/session-store'
import { useHearingStore } from '@proj-airi/stage-ui/stores/modules/hearing'
import { useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { useVoiceStore } from '@proj-airi/stage-ui/stores/voice'
import { addMilliseconds, subSeconds } from 'date-fns'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { render } from 'vitest-browser-vue'
import { defineComponent, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import {
  electronGetWindowLifecycleState,
  electronShortcutList,
  electronShortcutRegister,
  electronShortcutTriggered,
  electronWindowLifecycleChanged,
  shownChatSessionChanged,
} from '../../shared/eventa'
import { PUSH_TO_TALK_TRY_SHORTCUT_ID, usePushToTalkShortcut, usePushToTalkShortcutSettings, usePushToTalkTry } from './use-push-to-talk-shortcut'
import { SHOWN_CHAT_SESSION_LEASE_MS, useShownChatSessionReport } from './use-shown-chat-session'

const mocks = vi.hoisted(() => ({
  context: undefined as ReturnType<typeof createContext<unknown, { raw?: unknown }>> | undefined,
  chatWindowBus: undefined as ReturnType<typeof createBroadcastChannelContext>['context'] | undefined,
  register: vi.fn<(binding: ShortcutBinding) => Promise<ShortcutRegistrationResult>>(),
  unregister: vi.fn<(payload: { id: string }) => Promise<void>>(),
  list: vi.fn<() => Promise<ShortcutBinding[]>>(),
  /** The native state that the main process gives a chat window that asks. */
  windowVisible: true,
}))

/** The channel name of the speech bus in `@proj-airi/stage-ui/services/speech/bus`. */
const SPEECH_BUS_CHANNEL = 'proj-airi:pipelines:outputs:speech'

// NOTICE:
// A chat window is another renderer, so it has its own speech bus context on the same BroadcastChannel name.
// One test page has one bus context, so a chat that mounts while `chatWindowBus` is set takes that context instead.
// Removal condition: browser tests that run several Electron renderers.
vi.mock('@proj-airi/stage-ui/services/speech/bus', async (importOriginal) => {
  const original = await importOriginal<typeof import('@proj-airi/stage-ui/services/speech/bus')>()
  return { ...original, getSpeechBusContext: () => mocks.chatWindowBus ?? original.getSpeechBusContext() }
})

// NOTICE:
// The shortcut and window services run in the Electron main process. The doubles answer for them: an in-memory Eventa
// context carries trigger and window lifecycle events, and the register and unregister invokes are recorded.
// Removal condition: browser tests running inside an Electron renderer.
vi.mock('@proj-airi/electron-vueuse', async () => {
  const { createContext } = await import('@moeru/eventa')
  mocks.context = createContext<unknown, { raw?: unknown }>()
  return {
    getElectronEventaContext: () => mocks.context,
    useElectronEventaInvoke: (event: unknown) => {
      if (event === electronShortcutRegister)
        return mocks.register
      return event === electronShortcutList ? mocks.list : mocks.unregister
    },
  }
})

function windowLifecycleState(visible: boolean, reason: ElectronWindowLifecycleState['reason']): ElectronWindowLifecycleState {
  return { focused: visible, minimized: false, reason, updatedAt: Date.now(), visible }
}

// The window service of the main process answers the native state of the window.
defineInvokeHandler(mocks.context!, electronGetWindowLifecycleState, () => windowLifecycleState(mocks.windowVisible, 'snapshot'))

beforeEach(() => {
  mocks.windowVisible = true
  mocks.register.mockImplementation(async binding => ({ id: binding.id, ok: true }))
  mocks.unregister.mockResolvedValue(undefined)
  mocks.list.mockResolvedValue([])
})

afterEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
})

async function mountShortcut() {
  const pinia = createPinia()
  const screen = await render(defineComponent({
    setup() {
      usePushToTalkShortcut()
      return () => null
    },
  }), { global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false })] } })
  onTestFinished(() => {
    screen.unmount()
    disposePinia(pinia)
  })

  const voice = useVoiceStore()
  // The hold uses only `end` and `cancel` of the attempt. A real attempt would open the microphone and a transcriber.
  const attempt = { end: vi.fn(), cancel: vi.fn() }
  const beginManual = vi.spyOn(voice, 'beginManual').mockReturnValue(attempt as never)
  const hearing = useHearingStore()
  hearing.activeTranscriptionProvider = 'browser-web-speech-api'
  const sessions = useChatSessionStore()
  sessions.activeSessionId = 'alice'

  return { devices: useSettingsAudioDevice(), hearing, sessions, beginManual, attempt }
}

function trigger(phase: 'down' | 'up', id = 'voice-push-to-talk') {
  mocks.context!.emit(electronShortcutTriggered, { id, phase })
}

function wait(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Holds the shortcut longer than the 300 ms tap limit, after the messages of other windows arrive. */
async function holdAndRelease() {
  await wait(50)
  trigger('down')
  await wait(350)
  trigger('up')
}

/** Opens a chat window: a chat that reports `sessionId` from its own speech bus context. */
async function openChatWindow(sessionId: () => string) {
  const channel = new BroadcastChannel(SPEECH_BUS_CHANNEL)
  const bus = createBroadcastChannelContext(channel).context
  mocks.chatWindowBus = bus
  const screen = await render(defineComponent({
    setup() {
      useShownChatSessionReport(sessionId)
      return () => null
    },
  }))
  mocks.chatWindowBus = undefined

  let open = true
  function close() {
    if (!open)
      return
    open = false
    screen.unmount()
    channel.close()
  }
  onTestFinished(close)
  return { bus, close }
}

describe('usePushToTalkShortcut', () => {
  it('registers a global hold binding only in Push to Talk mode with the microphone on', async () => {
    const { devices, hearing } = await mountShortcut()
    expect(mocks.register).not.toHaveBeenCalled()

    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    await vi.waitFor(() => expect(mocks.register).toHaveBeenCalledOnce())
    expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({
      id: 'voice-push-to-talk',
      accelerator: { modifiers: ['ctrl', 'shift'], key: 'Space' },
      scope: 'global',
      receiveKeyUps: true,
    }))

    const unregisterCalls = mocks.unregister.mock.calls.length
    hearing.inputMode = 'always-on'
    await vi.waitFor(() => expect(mocks.unregister.mock.calls.length).toBeGreaterThan(unregisterCalls))
    expect(mocks.register).toHaveBeenCalledOnce()
  })

  it('records speech for the session that was active at key down', async () => {
    const { devices, hearing, sessions, beginManual, attempt } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    trigger('down')
    trigger('down', 'toggle-main-window')
    sessions.activeSessionId = 'bob'
    await new Promise(resolve => setTimeout(resolve, 350))
    trigger('up')

    expect(beginManual).toHaveBeenCalledOnce()
    expect(beginManual).toHaveBeenCalledWith('alice')
    expect(attempt.end).toHaveBeenCalledOnce()
    expect(attempt.cancel).not.toHaveBeenCalled()
  })

  it('cancels a short tap', async () => {
    const { devices, hearing, attempt } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    trigger('down')
    trigger('up')

    expect(attempt.cancel).toHaveBeenCalledOnce()
    expect(attempt.end).not.toHaveBeenCalled()
  })

  it('cancels the running hold when the shortcut changes during the hold', async () => {
    // Review: https://github.com/moeru-ai/airi/pull/2729#discussion_r4239147479
    const { devices, hearing, attempt } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'
    await vi.waitFor(() => expect(mocks.register).toHaveBeenCalledOnce())

    trigger('down')
    usePushToTalkShortcutSettings().accelerator.value = { modifiers: ['alt'], key: 'KeyP' }

    await vi.waitFor(() => expect(attempt.cancel).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(mocks.register).toHaveBeenLastCalledWith(expect.objectContaining({ accelerator: { modifiers: ['alt'], key: 'KeyP' } })))
    // The old key up never arrives after rebinding. A later key up from the new binding must not end the cancelled attempt.
    trigger('up')
    expect(attempt.end).not.toHaveBeenCalled()
  })

  it('ignores the shortcut in Always on mode', async () => {
    const { devices, beginManual } = await mountShortcut()
    devices.enabled = true

    trigger('down')

    expect(beginManual).not.toHaveBeenCalled()
  })

  // https://github.com/moeru-ai/airi/issues/3655
  // ROOT CAUSE:
  //
  // If a chat window shows another session, the stage window's shortcut used its own session:
  //
  //   sessionId: () => sessions.activeSessionId
  //
  // Chat composers now report their shown session on the speech bus. The shortcut passes the newest report, and
  // `useVoicePushToTalk` falls back to the stage session when no report holds:
  //
  //   sessionId: () => options.sessionId?.() ?? sessions.activeSessionId
  it('records speech for the session that a chat window shows (Issue #3655)', async () => {
    const chatSession = ref('bob')
    // The chat window opened before the stage window, so it reports when the stage window asks.
    const chatWindow = await openChatWindow(() => chatSession.value)
    const { devices, hearing, beginManual } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('bob')

    // The user switches to, or creates, another session in the chat window.
    chatSession.value = 'carol'
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('carol')

    chatWindow.close()
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('alice')
  })

  it('records speech for the stage session while a fullscreen chat hides behind another surface (Issue #3655)', async () => {
    const chatInFront = ref(true)
    // The separate workspace window keeps its fullscreen chat mounted behind another surface, such as Settings.
    await openChatWindow(() => chatInFront.value ? 'bob' : '')
    const { devices, hearing, beginManual } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('bob')

    chatInFront.value = false
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('alice')

    chatInFront.value = true
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('bob')
  })

  // https://github.com/moeru-ai/airi/issues/3655
  // ROOT CAUSE:
  //
  // A `show: false` window that Electron did not show yet can have a visible document:
  //
  //   visibility.value === 'visible' ? sessionId() : ''
  //
  // The report now also needs the native window state:
  //
  //   visibility.value === 'visible' && windowShown.value ? sessionId() : ''
  it('records speech for the stage session while the native chat window is not shown yet (Issue #3655)', async () => {
    // The floating chat loads in a window created with `show: false`. While the stage covers the display, the window
    // stays hidden, but Electron can still report a visible document for it.
    mocks.windowVisible = false
    await openChatWindow(() => 'bob')
    const { devices, hearing, beginManual } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('alice')

    mocks.context!.emit(electronWindowLifecycleChanged, windowLifecycleState(true, 'show'))
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('bob')

    mocks.context!.emit(electronWindowLifecycleChanged, windowLifecycleState(false, 'hide'))
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('alice')
  })

  it('records speech for the stage session after the report of a destroyed chat window ends (Issue #3655)', async () => {
    const { devices, hearing, beginManual } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'
    const channel = new BroadcastChannel(SPEECH_BUS_CHANNEL)
    onTestFinished(() => channel.close())

    // A destroyed window sends no last report. Its last renewal holds until its lease ends.
    createBroadcastChannelContext(channel).context.emit(shownChatSessionChanged, {
      originId: 'destroyed-window',
      sessionId: 'bob',
      changedAt: Date.now(),
      until: addMilliseconds(Date.now(), 600).getTime(),
    })
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('bob')

    await wait(300)
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('alice')
  })

  it('records speech for the chat whose session changed last when the reports arrive out of order (Issue #3655)', async () => {
    const { devices, hearing, beginManual } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'
    const channel = new BroadcastChannel(SPEECH_BUS_CHANNEL)
    onTestFinished(() => channel.close())
    const bus = createBroadcastChannelContext(channel).context
    const until = addMilliseconds(Date.now(), SHOWN_CHAT_SESSION_LEASE_MS).getTime()

    // After a reload of the stage window, two chat windows answer its request in any order.
    // The chat that changed its session last answers first here.
    bus.emit(shownChatSessionChanged, { originId: 'newer-chat', sessionId: 'carol', changedAt: subSeconds(Date.now(), 1).getTime(), until })
    bus.emit(shownChatSessionChanged, { originId: 'older-chat', sessionId: 'bob', changedAt: subSeconds(Date.now(), 10).getTime(), until })
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('carol')
  })

  it('keeps recording for a shown chat after its first lease ends (Issue #3655)', { timeout: 10_000 }, async () => {
    await openChatWindow(() => 'bob')
    const { devices, hearing, beginManual } = await mountShortcut()
    devices.enabled = true
    hearing.inputMode = 'push-to-talk'

    await wait(SHOWN_CHAT_SESSION_LEASE_MS + 500)
    await holdAndRelease()
    expect(beginManual).toHaveBeenLastCalledWith('bob')
  })
})

describe('usePushToTalkTry', () => {
  async function startTry(trusted: boolean) {
    const events: string[] = []
    let stop: (() => void) | undefined
    const screen = await render(defineComponent({
      setup() {
        const tryShortcut = usePushToTalkTry(async () => trusted)
        stop = tryShortcut(event => events.push(event.phase))
        return () => null
      },
    }))
    onTestFinished(() => screen.unmount())
    return { events, stop: () => stop?.() }
  }

  it('registers nothing without Accessibility, because a registration would show the macOS prompt', async () => {
    const { events } = await startTry(false)

    trigger('down', PUSH_TO_TALK_TRY_SHORTCUT_ID)
    await Promise.resolve()

    expect(mocks.register).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('registers a try binding with Accessibility, reports its triggers, and removes it when stopped', async () => {
    const { events, stop } = await startTry(true)
    await vi.waitFor(() => expect(mocks.register).toHaveBeenCalledWith(expect.objectContaining({ id: PUSH_TO_TALK_TRY_SHORTCUT_ID, scope: 'global', receiveKeyUps: true })))

    trigger('down', PUSH_TO_TALK_TRY_SHORTCUT_ID)
    trigger('up', PUSH_TO_TALK_TRY_SHORTCUT_ID)
    // Triggers of other features do not count.
    trigger('down', 'spotlight')
    expect(events).toEqual(['down', 'up'])

    stop()
    expect(mocks.unregister).toHaveBeenLastCalledWith({ id: PUSH_TO_TALK_TRY_SHORTCUT_ID })
  })

  it('keeps the binding of a new try when an earlier try stops while it registers', async () => {
    // The page starts a new try when the status changes. Both tries use one ID, so their calls must not interleave.
    const registered = new Set<string>()
    mocks.register.mockImplementation(async (binding) => {
      registered.add(binding.id)
      return { id: binding.id, ok: true }
    })
    mocks.unregister.mockImplementation(async ({ id }) => {
      registered.delete(id)
    })
    let tryShortcut: ReturnType<typeof usePushToTalkTry> | undefined
    const screen = await render(defineComponent({
      setup() {
        tryShortcut = usePushToTalkTry(async () => true)
        return () => null
      },
    }))
    onTestFinished(() => screen.unmount())

    const stopFirst = tryShortcut!(() => {})
    stopFirst()
    tryShortcut!(() => {})

    await vi.waitFor(() => expect(mocks.register).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(registered.has(PUSH_TO_TALK_TRY_SHORTCUT_ID)).toBe(true))
  })

  it('follows the Push to Talk binding when the stage window already holds the keys', async () => {
    mocks.register.mockImplementation(async binding => ({ id: binding.id, ok: false, reason: 'conflict' }))
    mocks.list.mockResolvedValue([{ id: 'voice-push-to-talk', accelerator: { modifiers: ['ctrl', 'shift'], key: 'Space' }, scope: 'global', receiveKeyUps: true }])
    const { events, stop } = await startTry(true)
    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled())
    await vi.waitFor(() => {
      trigger('down')
      expect(events).toContain('down')
    })

    stop()
    // The try does not own that binding, so it leaves it registered.
    expect(mocks.unregister).not.toHaveBeenCalledWith({ id: 'voice-push-to-talk' })
  })
})
