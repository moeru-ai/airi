import type { ElectronMainContextExtensions, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { ShortcutBinding } from '@proj-airi/stage-shared/global-shortcut'
import type { BrowserWindow } from 'electron'

import type { EventaContext } from './global-shortcut'

import { EventEmitter } from 'node:events'

import { ShortcutFailureReasons } from '@proj-airi/stage-shared/global-shortcut'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function exampleBinding(id: string, key = 'KeyK'): ShortcutBinding {
  return {
    id,
    accelerator: { modifiers: ['cmd-or-ctrl', 'shift'], key },
    scope: 'global',
  }
}

interface MockContext {
  emit: ReturnType<typeof vi.fn>
  invokeHandlers: Map<string, (payload: unknown) => unknown>
}

interface MockWindow {
  once: ReturnType<typeof vi.fn>
  /** Manually trigger the registered `closed` handler. */
  close: () => void
}

function createMockContext(): MockContext {
  return {
    emit: vi.fn(),
    invokeHandlers: new Map(),
  }
}

// NOTICE:
// MockWindow only models what the driver touches: subscribing to a
// `'closed'` event. The mock exposes a manual `close()` so tests can
// assert the auto-cleanup path.
function createMockWindow(): MockWindow {
  let closedHandler: (() => void) | undefined
  return {
    once: vi.fn((event: string, handler: () => void) => {
      if (event === 'closed')
        closedHandler = handler
    }),
    close() {
      closedHandler?.()
    },
  }
}

// NOTICE:
// MockContext / MockWindow are intentionally minimal — only what the
// driver touches. Casting through `unknown` lets us pass them to
// `service.registerWindow` whose typed signature wants the full
// `EventaContext` and `BrowserWindow` types.
function asEventaContext(ctx: MockContext): EventaContext {
  return ctx as unknown as EventaContext
}

function asBrowserWindow(window: MockWindow | EventEmitter): BrowserWindow {
  return window as unknown as BrowserWindow
}

function registerMockWindow(service: { registerWindow: (params: { context: EventaContext, window: BrowserWindow }) => void }, ctx: MockContext): MockWindow {
  const window = createMockWindow()
  service.registerWindow({
    context: asEventaContext(ctx),
    window: asBrowserWindow(window),
  })
  return window
}

/**
 * Mocks the heavy collaborators (`electron`, eventa, bootkit, logger)
 * so the driver can be exercised through its public interface in a
 * single test file.
 */
async function setupMocks() {
  const registerMock = vi.fn<(accelerator: string, callback: () => void) => boolean>(() => true)
  const unregisterMock = vi.fn<(accelerator: string) => void>()
  const unregisterAllMock = vi.fn<() => void>()
  const triggerCallbacks = new Map<string, () => void>()

  registerMock.mockImplementation((accelerator, callback) => {
    triggerCallbacks.set(accelerator, callback)
    return true
  })
  unregisterMock.mockImplementation((accelerator) => {
    triggerCallbacks.delete(accelerator)
  })
  unregisterAllMock.mockImplementation(() => {
    triggerCallbacks.clear()
  })

  const onAppBeforeQuitMock = vi.fn<(fn: () => void | Promise<void>) => void>()

  vi.doMock('electron', () => ({
    globalShortcut: {
      register: registerMock,
      unregister: unregisterMock,
      unregisterAll: unregisterAllMock,
    },
    systemPreferences: {
      isTrustedAccessibilityClient: vi.fn(() => true),
    },
  }))

  vi.doMock('./global-shortcut-uiohook', () => ({
    createUiohookDriver: () => ({
      // The real driver answers at once. An async double would leave the binding out of the active map.
      tryRegister: vi.fn((binding: ShortcutBinding) => ({ id: binding.id, ok: true })),
      unregisterById: vi.fn(),
      unregisterAll: vi.fn(),
      dispose: vi.fn(),
    }),
  }))

  vi.doMock('@moeru/eventa', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@moeru/eventa')>()
    return {
      ...actual,
      defineInvokeHandler: (context: MockContext, eventa: { sendEvent: { id: string } }, handler: (payload: unknown) => unknown) => {
        // `defineInvokeEventa('foo')` returns `{ sendEvent: { id: 'foo-send' }, ... }`;
        // strip the `-send` suffix so test lookups match the contract name.
        const id = eventa.sendEvent.id.replace(/-send$/, '')
        context.invokeHandlers.set(id, handler)
      },
    }
  })

  vi.doMock('../../libs/bootkit/lifecycle', () => ({
    onAppBeforeQuit: onAppBeforeQuitMock,
  }))

  vi.doMock('@guiiai/logg', () => ({
    useLogg: () => ({
      useGlobalConfig: () => ({
        warn: vi.fn(),
        withError: vi.fn(() => ({ warn: vi.fn() })),
      }),
    }),
  }))

  const { setupGlobalShortcutService } = await import('./global-shortcut')

  return {
    setupGlobalShortcutService,
    registerMock,
    unregisterMock,
    unregisterAllMock,
    triggerCallbacks,
    onAppBeforeQuitMock,
  }
}

describe('setupGlobalShortcutService', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('registers a binding via the invoke handler', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const handler = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')
    expect(handler).toBeDefined()

    const result = handler!(exampleBinding('toggle')) as { id: string, ok: boolean }
    expect(result).toEqual({ id: 'toggle', ok: true })
    expect(m.registerMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+K', expect.any(Function))
  })

  it('routes receiveKeyUps:true to the uiohook driver and bypasses electron.globalShortcut', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const handler = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    const result = await handler({ ...exampleBinding('ptt'), receiveKeyUps: true }) as { id: string, ok: boolean }
    expect(result).toEqual({ id: 'ptt', ok: true })
    expect(m.registerMock).not.toHaveBeenCalled()
  })

  it('reports conflict when globalShortcut.register returns false', async () => {
    const m = await setupMocks()
    m.registerMock.mockImplementationOnce(() => false)
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const handler = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    const result = handler(exampleBinding('toggle')) as { id: string, ok: boolean, reason?: string }
    expect(result).toEqual({ id: 'toggle', ok: false, reason: ShortcutFailureReasons.Conflict })
  })

  it('rejects duplicate id with reason "duplicate-id" without touching globalShortcut', async () => {
    // Strict registration: the second register call under the same id
    // must fail explicitly so silent overrides between unrelated
    // registration sites cannot happen. Callers rebind by calling
    // `unregister` first.
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const handler = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    const first = handler(exampleBinding('toggle', 'KeyK')) as { ok: boolean }
    const second = handler(exampleBinding('toggle', 'KeyZ')) as { id: string, ok: boolean, reason?: string }

    expect(first.ok).toBe(true)
    expect(second).toEqual({ id: 'toggle', ok: false, reason: ShortcutFailureReasons.DuplicateId })
    expect(m.registerMock).toHaveBeenCalledTimes(1)
    expect(m.unregisterMock).not.toHaveBeenCalled()
  })

  it('rebinds main-owned shortcuts transactionally', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    service.registerMainShortcut({
      binding: exampleBinding('spotlight', 'KeyA'),
      onTriggered: vi.fn(),
    })
    const secondTriggered = vi.fn()
    const success = service.registerMainShortcut({
      binding: exampleBinding('spotlight', 'KeyB'),
      onTriggered: secondTriggered,
    })

    expect(success).toEqual({ id: 'spotlight', ok: true })
    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+A')
    m.triggerCallbacks.get('CmdOrCtrl+Shift+B')?.()
    expect(secondTriggered).toHaveBeenCalledTimes(1)

    const oldTriggered = vi.fn()
    service.registerMainShortcut({ binding: exampleBinding('spotlight', 'KeyA'), onTriggered: oldTriggered })
    m.unregisterMock.mockClear()
    m.registerMock.mockImplementationOnce(() => false)
    const result = service.registerMainShortcut({
      binding: exampleBinding('spotlight', 'KeyC'),
      onTriggered: vi.fn(),
    })

    expect(result).toEqual({ id: 'spotlight', ok: false, reason: ShortcutFailureReasons.Conflict })
    expect(m.unregisterMock).not.toHaveBeenCalled()
    m.triggerCallbacks.get('CmdOrCtrl+Shift+A')?.()
    expect(oldTriggered).toHaveBeenCalledTimes(1)
  })

  it('replaces the callback when rebinding a main-owned shortcut to the same accelerator', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const oldTriggered = vi.fn()
    const nextTriggered = vi.fn()

    service.registerMainShortcut({
      binding: exampleBinding('spotlight', 'KeyA'),
      onTriggered: oldTriggered,
    })
    const result = service.registerMainShortcut({
      binding: exampleBinding('spotlight', 'KeyA'),
      onTriggered: nextTriggered,
    })

    expect(result).toEqual({ id: 'spotlight', ok: true })
    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+A')
    m.triggerCallbacks.get('CmdOrCtrl+Shift+A')?.()
    expect(oldTriggered).not.toHaveBeenCalled()
    expect(nextTriggered).toHaveBeenCalledTimes(1)
  })

  it('rejects a uiohook binding whose key combination a main-owned Electron binding uses', async () => {
    // Review: https://github.com/moeru-ai/airi/pull/2729#discussion_r4239027482
    // The uiohook driver does not consume key events, so a hold binding on the Spotlight accelerator fired both.
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    service.registerMainShortcut({ binding: exampleBinding('spotlight', 'KeyA'), onTriggered: vi.fn() })
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const handler = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    const result = await handler({ id: 'ptt', accelerator: { modifiers: ['shift', 'cmd-or-ctrl'], key: 'KeyA' }, scope: 'global', receiveKeyUps: true })

    expect(result).toEqual({ id: 'ptt', ok: false, reason: ShortcutFailureReasons.Conflict })
    const list = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:list')!
    expect(list(undefined)).toEqual([exampleBinding('spotlight', 'KeyA')])
  })

  it('rejects a main-owned rebinding to a key combination that a uiohook binding uses', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)
    const handler = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    await handler({ ...exampleBinding('ptt', 'Space'), receiveKeyUps: true })

    const result = service.registerMainShortcut({ binding: exampleBinding('spotlight', 'Space'), onTriggered: vi.fn() })

    expect(result).toEqual({ id: 'spotlight', ok: false, reason: ShortcutFailureReasons.Conflict })
    expect(m.registerMock).not.toHaveBeenCalled()
  })

  it('allows a binding to keep its own key combination when it rebinds', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    service.registerMainShortcut({ binding: exampleBinding('spotlight', 'KeyA'), onTriggered: vi.fn() })

    const result = service.registerMainShortcut({ binding: exampleBinding('spotlight', 'KeyA'), onTriggered: vi.fn() })

    expect(result).toEqual({ id: 'spotlight', ok: true })
  })

  it('allows re-register after explicit unregister', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const reg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    const unreg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:unregister')!

    reg(exampleBinding('toggle', 'KeyK'))
    unreg({ id: 'toggle' })
    const result = reg(exampleBinding('toggle', 'KeyZ')) as { ok: boolean }

    expect(result.ok).toBe(true)
    expect(m.registerMock).toHaveBeenLastCalledWith('CmdOrCtrl+Shift+Z', expect.any(Function))
  })

  it('broadcasts a "down" trigger to every registered context', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctxA = createMockContext()
    const ctxB = createMockContext()
    registerMockWindow(service, ctxA)
    registerMockWindow(service, ctxB)

    const handler = ctxA.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    handler(exampleBinding('toggle'))

    const callback = m.triggerCallbacks.get('CmdOrCtrl+Shift+K')
    expect(callback).toBeDefined()
    callback!()

    expect(ctxA.emit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'eventa:event:electron:shortcut:triggered' }),
      { id: 'toggle', phase: 'down' },
    )
    expect(ctxB.emit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'eventa:event:electron:shortcut:triggered' }),
      { id: 'toggle', phase: 'down' },
    )
  })

  it('routes Push to Talk only to the voice host using the latest visible chat (Issue #3655)', async () => {
    const m = await setupMocks()
    const { createContext } = await import('@moeru/eventa')
    const { electronChatSessionShown, PUSH_TO_TALK_SHORTCUT_ID: id } = await import('../../../shared/eventa')
    const service = m.setupGlobalShortcutService()

    function chat() {
      const context = createContext<ElectronMainContextExtensions, ElectronMainEmitOptions>()
      const window = Object.assign(new EventEmitter(), {
        webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, isCrashed: () => false }),
        isDestroyed: () => false,
        isVisible: vi.fn(() => true),
        isMinimized: vi.fn(() => false),
      })
      service.registerChatWindow({ context, window: asBrowserWindow(window) })
      return { window, show: (sessionId: string) => context.emit(electronChatSessionShown, sessionId) }
    }

    // Both chats predate the stage renderer. Its reload needs no reports from them.
    const floating = chat()
    const workspace = chat()
    floating.show('first')
    workspace.show('second')
    floating.window.isVisible.mockReturnValue(false)
    floating.show('third')

    const stage = createMockContext()
    const settings = createMockContext()
    registerMockWindow(service, settings)
    service.registerWindow({ context: asEventaContext(stage), window: asBrowserWindow(createMockWindow()), voiceHost: true })
    stage.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!(exampleBinding(id))
    const press = m.triggerCallbacks.get('CmdOrCtrl+Shift+K')!

    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down', sessionId: 'second' })
    expect(settings.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down' })

    floating.window.isVisible.mockReturnValue(true)
    floating.window.emit('show')
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down', sessionId: 'third' })
    floating.window.isMinimized.mockReturnValue(true)
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down', sessionId: 'second' })

    // Settings covers the fullscreen chat. The panel stays mounted.
    workspace.show('')
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down' })
    floating.window.isMinimized.mockReturnValue(false)
    floating.window.emit('restore')
    workspace.show('fourth')
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down', sessionId: 'fourth' })

    workspace.window.emit('closed')
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down', sessionId: 'third' })
    floating.window.webContents.emit('did-navigate')
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down' })
    floating.show('after-reload')
    floating.window.webContents.emit('render-process-gone')
    press()
    expect(stage.emit).toHaveBeenLastCalledWith(expect.anything(), { id, phase: 'down' })
  })

  it('tells only the voice host which session the visible chat shows', async () => {
    const m = await setupMocks()
    const { createContext } = await import('@moeru/eventa')
    const { electronChatSessionShown, electronVoiceHostChatSessionChanged } = await import('../../../shared/eventa')
    const service = m.setupGlobalShortcutService()

    function chat() {
      const context = createContext<ElectronMainContextExtensions, ElectronMainEmitOptions>()
      const window = Object.assign(new EventEmitter(), {
        webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false, isCrashed: () => false }),
        isDestroyed: () => false,
        isVisible: vi.fn(() => true),
        isMinimized: vi.fn(() => false),
      })
      service.registerChatWindow({ context, window: asBrowserWindow(window) })
      return { window, show: (sessionId: string) => context.emit(electronChatSessionShown, sessionId) }
    }
    const stage = createMockContext()
    const settings = createMockContext()
    registerMockWindow(service, settings)
    const floating = chat()
    // The chat reports before the stage page loads, so the page asks for the session.
    floating.show('first')
    service.registerWindow({ context: asEventaContext(stage), window: asBrowserWindow(createMockWindow()), voiceHost: true })
    const read = stage.invokeHandlers.get('eventa:invoke:electron:voice-host:chat-session')!
    const told = () => stage.emit.mock.calls.filter(([event]) => event.id === electronVoiceHostChatSessionChanged.id).map(([, sessionId]) => sessionId)
    expect(read(undefined)).toBe('first')

    floating.show('second')
    floating.show('second')
    expect(told()).toEqual(['second'])

    const workspace = chat()
    workspace.show('third')
    floating.window.emit('show')
    expect(told()).toEqual(['second', 'third', 'second'])

    floating.window.isMinimized.mockReturnValue(true)
    floating.window.emit('minimize')
    workspace.window.isVisible.mockReturnValue(false)
    workspace.window.emit('hide')
    expect(told()).toEqual(['second', 'third', 'second', 'third', ''])
    expect(read(undefined)).toBe('')

    floating.window.isMinimized.mockReturnValue(false)
    floating.window.emit('restore')
    floating.window.emit('closed')
    expect(told().slice(5)).toEqual(['second', ''])
    expect(settings.emit).not.toHaveBeenCalled()
    expect(settings.invokeHandlers.has('eventa:invoke:electron:voice-host:chat-session')).toBe(false)
  })

  it('unregister removes the active binding', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const reg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    reg(exampleBinding('toggle'))
    const unreg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:unregister')!
    unreg({ id: 'toggle' })

    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+K')
  })

  it('list returns currently active bindings', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const reg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    reg(exampleBinding('a', 'KeyA'))
    reg(exampleBinding('b', 'KeyB'))

    const list = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:list')!
    const result = list(undefined) as ShortcutBinding[]
    expect(result.map(b => b.id).sort()).toEqual(['a', 'b'])
  })

  it('unregisterAll only unregisters bindings owned by this service', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const reg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    reg(exampleBinding('a', 'KeyA'))
    reg(exampleBinding('b', 'KeyB'))
    const unregAll = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:unregister-all')!
    unregAll(undefined)

    expect(m.unregisterAllMock).not.toHaveBeenCalled()
    expect(m.unregisterMock).toHaveBeenCalledTimes(2)
    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+A')
    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+B')

    const list = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:list')!
    expect(list(undefined)).toEqual([])
  })

  it('removes a context from broadcast set when its window closes', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()

    const ctxA = createMockContext()
    const ctxB = createMockContext()
    const winA = registerMockWindow(service, ctxA)
    registerMockWindow(service, ctxB)

    // ctxB owns the binding, so closing ctxA's window keeps it registered.
    const handler = ctxB.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    handler(exampleBinding('toggle'))

    // ctxA's window closes; subsequent triggers should only reach ctxB
    winA.close()
    const callback = m.triggerCallbacks.get('CmdOrCtrl+Shift+K')!
    callback()

    expect(ctxA.emit).not.toHaveBeenCalled()
    expect(ctxB.emit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'eventa:event:electron:shortcut:triggered' }),
      { id: 'toggle', phase: 'down' },
    )
  })

  it('releases the bindings of a window when the window closes', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctxA = createMockContext()
    const ctxB = createMockContext()
    const winA = registerMockWindow(service, ctxA)
    registerMockWindow(service, ctxB)

    ctxA.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!(exampleBinding('a', 'KeyA'))
    ctxB.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!(exampleBinding('b', 'KeyB'))
    winA.close()

    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+A')
    expect(m.unregisterMock).not.toHaveBeenCalledWith('CmdOrCtrl+Shift+B')
    const list = ctxB.invokeHandlers.get('eventa:invoke:electron:shortcut:list')!
    expect((list(undefined) as ShortcutBinding[]).map(binding => binding.id)).toEqual(['b'])
    // The key combination of the closed window is free again.
    const result = ctxB.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!(exampleBinding('c', 'KeyA')) as { ok: boolean }
    expect(result.ok).toBe(true)
  })

  // https://github.com/moeru-ai/airi/pull/3383#discussion_r4553727561
  // ROOT CAUSE:
  //
  // The uiohook driver loads at its first use. A window that closed during the load released nothing,
  // because its binding had no owner yet. The binding stayed, so the reopened window got `duplicate-id`.
  //
  // We fixed this by releasing a registration that finishes after its window closed.
  it('releases a registration that finishes after its window closed', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    const win = registerMockWindow(service, ctx)

    const pending = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!({ ...exampleBinding('ptt'), receiveKeyUps: true })
    win.close()
    await pending

    const reopened = createMockContext()
    registerMockWindow(service, reopened)
    const result = await reopened.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!({ ...exampleBinding('ptt'), receiveKeyUps: true })
    expect(result).toEqual({ id: 'ptt', ok: true })
  })

  it('hooks dispose into onAppBeforeQuit and clears state on call', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    expect(m.onAppBeforeQuitMock).toHaveBeenCalledTimes(1)

    const ctx = createMockContext()
    registerMockWindow(service, ctx)
    const reg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    reg(exampleBinding('a'))

    service.dispose()
    expect(m.unregisterMock).toHaveBeenCalledWith('CmdOrCtrl+Shift+K')

    // After dispose, a fresh trigger callback should not reach contexts
    const callback = m.triggerCallbacks.get('CmdOrCtrl+Shift+K')
    callback?.()
    expect(ctx.emit).not.toHaveBeenCalled()
  })

  it('rejects malformed register payloads at the IPC boundary', async () => {
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const reg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:register')!
    expect(() => reg({})).toThrow(TypeError)
    expect(() => reg({ id: 'no-accel' })).toThrow(TypeError)
    expect(() => reg({ accelerator: { modifiers: [], key: 'KeyK' } })).toThrow(TypeError)
    expect(m.registerMock).not.toHaveBeenCalled()
  })

  it('ignores unregister payloads with missing id and skips unknown ids', async () => {
    // The Eventa contract types `payload` as `{ id: string }`, so a
    // `null`/`undefined` payload is a programmer error and surfaces as
    // a thrown TypeError. A well-shaped payload with an empty or
    // unknown id is a no-op.
    const m = await setupMocks()
    const service = m.setupGlobalShortcutService()
    const ctx = createMockContext()
    registerMockWindow(service, ctx)

    const unreg = ctx.invokeHandlers.get('eventa:invoke:electron:shortcut:unregister')!
    expect(() => unreg({ id: '' })).not.toThrow()
    expect(() => unreg({ id: 'never-registered' })).not.toThrow()
    expect(m.unregisterMock).not.toHaveBeenCalled()
  })
})
