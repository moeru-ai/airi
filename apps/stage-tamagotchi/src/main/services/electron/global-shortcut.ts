import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { ShortcutBinding, ShortcutRegistrationResult } from '@proj-airi/stage-shared/global-shortcut'
import type { BrowserWindow } from 'electron'

import type { UiohookDriver } from './global-shortcut-uiohook'

import process from 'node:process'

import { useLogg } from '@guiiai/logg'
import { defineInvokeHandler } from '@moeru/eventa'
import { isRendererUnavailable, onWindowClosed } from '@proj-airi/electron-vueuse/main'
import { formatElectronAccelerator, isSameKeyCombination, ShortcutFailureReasons } from '@proj-airi/stage-shared/global-shortcut'
import { globalShortcut } from 'electron'

import {
  electronChatSessionShown,
  electronShortcutList,
  electronShortcutRegister,
  electronShortcutTriggered,
  electronShortcutUnregister,
  electronShortcutUnregisterAll,
  electronVoiceHostChatSession,
  electronVoiceHostChatSessionChanged,
  PUSH_TO_TALK_SHORTCUT_ID,
} from '../../../shared/eventa'
import { onAppBeforeQuit } from '../../libs/bootkit/lifecycle'

export type EventaContext = ReturnType<typeof createContext>['context']

export interface RegisterWindowParams {
  context: EventaContext
  window: BrowserWindow
}

export interface RegisterMainShortcutParams {
  binding: ShortcutBinding
  onTriggered: () => void
}

export interface GlobalShortcutService {
  registerWindow: (params: RegisterWindowParams & { voiceHost?: boolean }) => void
  registerChatWindow: (params: RegisterWindowParams) => void
  registerMainShortcut: (params: RegisterMainShortcutParams) => ShortcutRegistrationResult
  dispose: () => void
}

type ActiveBinding
  = | { binding: ShortcutBinding, owner: 'renderer', driver: 'electron', electronAccelerator: string }
    | { binding: ShortcutBinding, owner: 'main', driver: 'electron', electronAccelerator: string, onTriggered: () => void }
    | { binding: ShortcutBinding, owner: 'renderer', driver: 'uiohook' }

export function setupGlobalShortcutService(): GlobalShortcutService {
  const log = useLogg('global-shortcut').useGlobalConfig()

  const contexts = new Set<EventaContext>()
  let voiceHost: EventaContext | undefined
  // Insertion order tracks the last session change or window reveal. Stage can reload without asking chats to report again.
  const chats = new Map<BrowserWindow, string>()
  let announcedSession = ''

  function registerChatWindow({ window, context }: RegisterWindowParams) {
    function report(sessionId?: string) {
      chats.delete(window)
      if (sessionId)
        chats.set(window, sessionId)
      announceSession()
    }

    // Only the chat manager supplies these window-scoped IPC contexts. The renderer never chooses a window ID.
    context.on(electronChatSessionShown, ({ body }) => report(body))
    const reveal = () => report(chats.get(window))
    window.on('show', reveal)
    window.on('restore', reveal)
    // Push to Talk reads the session on each press. Continuous listening reads it when speech starts, so it needs each change.
    window.on('hide', announceSession)
    window.on('minimize', announceSession)
    const clear = () => report()
    window.webContents.on('did-navigate', clear)
    window.webContents.on('render-process-gone', clear)
    onWindowClosed(window, clear)
  }

  function shownSession() {
    let latest: string | undefined
    for (const [window, sessionId] of chats) {
      // Electron can report a visible document before the native window first appears.
      if (!isRendererUnavailable(window) && window.isVisible() && !window.isMinimized())
        latest = sessionId
    }
    return latest
  }

  function announceSession() {
    const sessionId = shownSession() ?? ''
    if (sessionId === announcedSession)
      return
    announcedSession = sessionId
    try {
      voiceHost?.emit(electronVoiceHostChatSessionChanged, sessionId)
    }
    catch (error) {
      log.withError(error).warn('Failed to send the shown chat session to the voice host')
    }
  }

  const active = new Map<string, ActiveBinding>()
  /** The window context that registered each renderer binding. A closed window releases its bindings. */
  const owners = new Map<string, EventaContext>()

  function broadcastTriggered(id: string, phase: 'down' | 'up') {
    for (const context of contexts) {
      try {
        const sessionId = context === voiceHost && id === PUSH_TO_TALK_SHORTCUT_ID && phase === 'down' ? shownSession() : undefined
        context.emit(electronShortcutTriggered, sessionId ? { id, phase, sessionId } : { id, phase })
      }
      catch (error) {
        log.withError(error).warn(`Failed to emit shortcut trigger for "${id}"`)
      }
    }
  }

  let uiohookDriver: UiohookDriver | undefined

  /**
   * Tells if another binding already uses the key combination of `binding`.
   *
   * Electron `globalShortcut` rejects a second registration of one accelerator, but the uiohook driver does not
   * register with the OS and does not consume key events. So a uiohook binding and an Electron binding with one
   * combination would both fire on one press. This check covers both drivers. A binding with the same ID is the
   * binding that a caller rebinds, so it is not a conflict.
   */
  function usedByAnotherBinding(binding: ShortcutBinding): boolean {
    for (const [id, entry] of active) {
      if (id !== binding.id && isSameKeyCombination(entry.binding.accelerator, binding.accelerator, { isMacOS: process.platform === 'darwin' }))
        return true
    }
    return false
  }

  function tryRegisterElectron(binding: ShortcutBinding): ShortcutRegistrationResult {
    const electronAccelerator = formatElectronAccelerator(binding.accelerator)
    const ok = globalShortcut.register(electronAccelerator, () => broadcastTriggered(binding.id, 'down'))

    if (!ok) {
      // `globalShortcut.register` returns false for several distinct
      // causes (held by another app, or denied by the OS for media
      // keys / Accessibility-gated combos on macOS). Electron does not
      // expose which case applied, so this driver reports `Conflict`
      // for both. The uiohook driver path can emit `Denied` directly.
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.Conflict }
    }

    active.set(binding.id, { binding, owner: 'renderer', driver: 'electron', electronAccelerator })
    return { id: binding.id, ok: true }
  }

  async function tryRegisterUiohook(binding: ShortcutBinding): Promise<ShortcutRegistrationResult> {
    if (!uiohookDriver) {
      // NOTICE:
      // uiohook-napi@1.5.5 ships an x86-64 binary in its Linux ARM64 prebuild.
      // Loading the existing driver only when needed keeps AIRI startup working.
      // Source: https://app.unpkg.com/uiohook-napi@1.5.5/files/prebuilds/linux-arm64
      // Remove this workaround when that prebuild contains an ARM64 binary.
      try {
        const { createUiohookDriver } = await import('./global-shortcut-uiohook')
        uiohookDriver = createUiohookDriver({ broadcastTriggered, logger: log })
      }
      catch (error) {
        log.withError(error).warn('uiohook driver is unavailable on this system')
        return { id: binding.id, ok: false, reason: ShortcutFailureReasons.Unsupported }
      }
    }

    const result = uiohookDriver.tryRegister(binding)
    if (result.ok)
      active.set(binding.id, { binding, owner: 'renderer', driver: 'uiohook' })
    return result
  }

  // Main-owned shortcuts stay live without a renderer context.
  function registerMainShortcut({ binding, onTriggered }: RegisterMainShortcutParams): ShortcutRegistrationResult {
    const existing = active.get(binding.id)
    if (existing && existing.owner !== 'main')
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.DuplicateId }
    if (usedByAnotherBinding(binding))
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.Conflict }

    const electronAccelerator = formatElectronAccelerator(binding.accelerator)
    const nextEntry: ActiveBinding = { binding, owner: 'main', driver: 'electron', electronAccelerator, onTriggered }
    if (existing?.electronAccelerator === electronAccelerator) {
      releaseEntry(binding.id, existing)
      if (globalShortcut.register(electronAccelerator, onTriggered)) {
        active.set(binding.id, nextEntry)
        return { id: binding.id, ok: true }
      }

      if (globalShortcut.register(existing.electronAccelerator, existing.onTriggered))
        active.set(binding.id, existing)
      else
        log.warn(`Failed to restore main-owned shortcut "${binding.id}" after rebinding failure`)
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.Conflict }
    }

    if (!globalShortcut.register(electronAccelerator, onTriggered))
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.Conflict }

    if (existing)
      releaseEntry(binding.id, existing)
    active.set(binding.id, nextEntry)
    return { id: binding.id, ok: true }
  }

  function releaseEntry(id: string, entry: ActiveBinding): void {
    if (entry.driver === 'electron') {
      try {
        globalShortcut.unregister(entry.electronAccelerator)
      }
      catch (error) {
        log.withError(error).warn(`Failed to unregister accelerator for "${id}"`)
      }
    }
    else {
      uiohookDriver?.unregisterById(id)
    }
    active.delete(id)
    owners.delete(id)
  }

  function tryRegister(binding: ShortcutBinding): ShortcutRegistrationResult | Promise<ShortcutRegistrationResult> {
    if (active.has(binding.id)) {
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.DuplicateId }
    }
    if (usedByAnotherBinding(binding))
      return { id: binding.id, ok: false, reason: ShortcutFailureReasons.Conflict }

    return binding.receiveKeyUps
      ? tryRegisterUiohook(binding)
      : tryRegisterElectron(binding)
  }

  function unregisterById(id: string): void {
    const entry = active.get(id)
    if (!entry || entry.owner === 'main')
      return

    releaseEntry(id, entry)
  }

  // Renderer resets must not drop main-owned shortcuts such as Spotlight.
  function unregisterAll(includeMainOwned = false): void {
    for (const [id, entry] of active) {
      if (!includeMainOwned && entry.owner === 'main')
        continue
      releaseEntry(id, entry)
    }
  }

  const registerWindow: GlobalShortcutService['registerWindow'] = ({ context, window, voiceHost: hostsVoice }) => {
    if (hostsVoice) {
      voiceHost = context
      defineInvokeHandler(context, electronVoiceHostChatSession, () => shownSession() ?? '')
    }
    contexts.add(context)
    onWindowClosed(window, () => {
      contexts.delete(context)
      if (context === voiceHost)
        voiceHost = undefined
      // A binding of a closed window has no listener left. It would also block its key combination for other windows.
      for (const [id, owner] of owners) {
        if (owner === context)
          unregisterById(id)
      }
    })

    function recordOwner(result: ShortcutRegistrationResult) {
      if (!result.ok)
        return result
      // The uiohook driver loads at its first use, so a registration can finish after its window closed. The closed
      // window released nothing, because the binding had no owner yet. No window reads the result.
      if (!contexts.has(context)) {
        unregisterById(result.id)
        return result
      }
      owners.set(result.id, context)
      return result
    }

    defineInvokeHandler(context, electronShortcutRegister, (binding) => {
      if (!binding.id) {
        throw new TypeError('electronShortcutRegister called with invalid binding payload')
      }
      const result = tryRegister(binding)
      return result instanceof Promise ? result.then(recordOwner) : recordOwner(result)
    })

    defineInvokeHandler(context, electronShortcutUnregister, (payload) => {
      if (!payload.id)
        return
      unregisterById(payload.id)
    })

    defineInvokeHandler(context, electronShortcutUnregisterAll, () => {
      unregisterAll()
    })

    defineInvokeHandler(context, electronShortcutList, () => {
      return Array.from(active.values(), entry => entry.binding)
    })
  }

  const dispose: GlobalShortcutService['dispose'] = () => {
    unregisterAll(true)
    uiohookDriver?.dispose()
    contexts.clear()
    chats.clear()
    voiceHost = undefined
  }

  onAppBeforeQuit(() => dispose())

  return { registerWindow, registerChatWindow, registerMainShortcut, dispose }
}
