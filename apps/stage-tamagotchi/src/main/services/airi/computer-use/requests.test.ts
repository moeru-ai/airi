import type { ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { BrowserWindow } from 'electron'

import type { ConfirmationApprovalView } from '../../../../shared/eventa/terminal-approval'

import { EventEmitter } from 'node:events'

import { defineInvoke } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { describe, expect, it, vi } from 'vitest'

import { chatRequestCancel, chatRequestFinish, chatRequestRegister, sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview } from '../../../../shared/eventa/terminal-approval'
import { createWindowIpc } from '../../../libs/electron/testing/window-ipc'
import { requireMainFrameSender } from '../../../libs/electron/window-context'
import { PendingActionManager } from './action-manager'
import { setupChatRequests } from './requests'

const electron = vi.hoisted(() => ({ fromWebContents: vi.fn(), getAllWindows: vi.fn() }))
vi.mock('electron', async () => ({
  ipcMain: new (await import('node:events')).EventEmitter(),
  BrowserWindow: electron,
}))

function fixture() {
  const ipc = new EventEmitter()
  const main = createContext(ipc as never)
  const runtime = createWindowIpc(ipc)
  const chat = createWindowIpc(ipc)
  const floating = createWindowIpc(ipc)
  const other = createWindowIpc(ipc)
  const windows = [runtime.window, chat.window, floating.window, other.window]
  electron.getAllWindows.mockReturnValue(windows)
  electron.fromWebContents.mockImplementation(sender => windows.find(window => window.webContents === sender))
  const presentConfirmation = vi.fn<(view: ConfirmationApprovalView, signal?: AbortSignal) => Promise<boolean>>().mockResolvedValue(false)
  const actions = new PendingActionManager()
  const getRuntime = vi.fn(() => runtime.window.webContents)
  const isChatWindow = vi.fn((window: BrowserWindow) => window === chat.window || window === floating.window)
  const chatRequests = setupChatRequests(main.context, actions, {
    getRuntime,
    isChatWindow,
    presentConfirmation,
  })
  const input = { sessionId: 'session-a', turnId: 'turn-a', text: 'Read the local time.' }
  const register = defineInvoke(runtime.context, chatRequestRegister)
  const sessionGrant = defineInvoke(chat.context, sessionApprovalGrant)
  const attribution = { ...input, senderWebContentsId: runtime.window.webContents.id }
  return { main, runtime, getRuntime, isChatWindow, chat, floating, other, actions, input, attribution, register, sessionGrant, presentConfirmation, presentComputerUse: chatRequests.presentComputerUse }
}

describe('main Chat request IPC', () => {
  it('admits only the designated Runtime and binds its independently observed source', async () => {
    const { main, runtime, other, actions, input, register, attribution } = fixture()
    const refused = await defineInvoke(other.context, chatRequestRegister)(input)
    expect(refused).toEqual({})
    const admitted = await register(input)
    expect(admitted.requestId).toBeTypeOf('string')
    expect(actions.validateRequest(admitted.requestId!, attribution).text).toBe(input.text)
    await expect(defineInvoke(other.context, chatRequestCancel)({ requestId: admitted.requestId! })).rejects.toThrow(/source/)
    runtime.window.webContents.emit('destroyed')
    expect(() => actions.validateRequest(admitted.requestId!, attribution)).toThrow(/cancelled/)
    await main.dispose()
  })

  it('does not accept a Turbo field in Runtime request data', async () => {
    const { main, register, input, presentConfirmation } = fixture()
    const forged = { ...input, terminalTurbo: true }
    await expect(register(forged)).rejects.toThrow()
    expect(presentConfirmation).not.toHaveBeenCalled()
    await main.dispose()
  })

  it('confines a Full grant to its conversation across multiple turns', async () => {
    const { main, runtime, chat, other, actions, input, attribution, register, sessionGrant, presentConfirmation } = fixture()
    const { sessionId } = input
    await expect(defineInvoke(other.context, sessionApprovalGrant)({ sessionId, lane: 'terminal', mode: 'full' })).resolves.toBe(false)
    await expect(defineInvoke(other.context, sessionApprovalGrantDetails)({ sessionId, lane: 'terminal' })).resolves.toBe(false)
    const readDetails = defineInvoke(chat.context, sessionApprovalGrantDetails)
    await expect(readDetails({ sessionId, lane: 'terminal' })).resolves.toEqual({ mode: 'ask' })
    // The chat shows the consent in its menu, and Main grants the mode that the chat sends.
    await expect(sessionGrant({ sessionId, lane: 'terminal', mode: 'full' })).resolves.toBe('full')
    expect(presentConfirmation).not.toHaveBeenCalled()
    const signal = actions.terminalTurboSignal(sessionId, attribution.senderWebContentsId)
    expect(signal?.aborted).toBe(false)
    expect(actions.terminalTurboSignal(sessionId, other.window.webContents.id)).toBeUndefined()
    await expect(readDetails({ sessionId: 'session-b', lane: 'terminal' })).resolves.toEqual({ mode: 'ask' })
    const first = await register(input)
    await defineInvoke(runtime.context, chatRequestFinish)({ requestId: first.requestId! })
    const next = await register({ ...input, turnId: 'turn-b' })
    expect(next.requestId).not.toBe(first.requestId)
    expect(actions.terminalTurboSignal(sessionId, attribution.senderWebContentsId)).toBe(signal)
    await expect(sessionGrant({ sessionId, lane: 'terminal', mode: 'ask' })).resolves.toBe('ask')
    expect(signal?.aborted).toBe(true)
    expect(actions.terminalTurboSignal(sessionId, attribution.senderWebContentsId)).toBeUndefined()
    await main.dispose()
  })

  it('keeps Terminal and Computer Use Turbo grants independent', async () => {
    const { main, actions, input, attribution, sessionGrant } = fixture()
    await expect(sessionGrant({ sessionId: input.sessionId, lane: 'terminal', mode: 'full' })).resolves.toBe('full')
    expect(actions.terminalTurboSignal(input.sessionId, attribution.senderWebContentsId)?.aborted).toBe(false)
    expect(actions.computerUseTurboSignal(input.sessionId, attribution.senderWebContentsId)).toBeUndefined()
    await expect(sessionGrant({ sessionId: input.sessionId, lane: 'computer_use', mode: 'full' })).resolves.toBe('full')
    expect(actions.computerUseTurboSignal(input.sessionId, attribution.senderWebContentsId)?.aborted).toBe(false)
    await expect(sessionGrant({ sessionId: input.sessionId, lane: 'terminal', mode: 'ask' })).resolves.toBe('ask')
    expect(actions.terminalTurboSignal(input.sessionId, attribution.senderWebContentsId)).toBeUndefined()
    expect(actions.computerUseTurboSignal(input.sessionId, attribution.senderWebContentsId)?.aborted).toBe(false)
    await main.dispose()
  })

  it('reports when Command Auto cannot read a workspace', async () => {
    const { main, input, sessionGrant, presentConfirmation } = fixture()
    await expect(sessionGrant({ sessionId: input.sessionId, lane: 'terminal', mode: 'auto' })).resolves.toEqual({ unavailableReason: 'workspace_unavailable' })
    expect(presentConfirmation).not.toHaveBeenCalled()
    await main.dispose()
  })

  it('reports when Computer Use Auto cannot read the foreground app', async () => {
    const { main, input, sessionGrant, presentConfirmation } = fixture()
    await expect(sessionGrant({ sessionId: input.sessionId, lane: 'computer_use', mode: 'auto' })).resolves.toEqual({ unavailableReason: 'foreground_unavailable' })
    expect(presentConfirmation).not.toHaveBeenCalled()
    await main.dispose()
  })

  it('reports when the foreground application name is blank', async () => {
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const presentConfirmation = vi.fn<(view: ConfirmationApprovalView, signal?: AbortSignal) => Promise<boolean>>().mockResolvedValue(true)
    const actions = new PendingActionManager()
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation,
      readForegroundApp: async () => ({ appName: '   ', windowTitle: 'Notes' }),
    })
    const sessionGrant = defineInvoke(chat.context, sessionApprovalGrant)
    await expect(sessionGrant({ sessionId: 'session-blank-app', lane: 'computer_use', mode: 'auto' })).resolves.toEqual({ unavailableReason: 'foreground_unavailable' })
    expect(presentConfirmation).not.toHaveBeenCalled()
    await main.dispose()
  })

  it('reports when the foreground application is a terminal', async () => {
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const presentConfirmation = vi.fn<(view: ConfirmationApprovalView, signal?: AbortSignal) => Promise<boolean>>().mockResolvedValue(true)
    const actions = new PendingActionManager()
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation,
      readForegroundApp: async () => ({ appName: 'Windows Terminal', windowTitle: 'PowerShell' }),
    })
    const sessionGrant = defineInvoke(chat.context, sessionApprovalGrant)
    await expect(sessionGrant({ sessionId: 'session-terminal-app', lane: 'computer_use', mode: 'auto' })).resolves.toEqual({ unavailableReason: 'foreground_denied' })
    expect(presentConfirmation).not.toHaveBeenCalled()
    await main.dispose()
  })

  it('grants Computer Use Auto for the app that its consent named', async () => {
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const presentConfirmation = vi.fn<(view: ConfirmationApprovalView, signal?: AbortSignal) => Promise<boolean>>().mockResolvedValue(true)
    const actions = new PendingActionManager()
    let foregroundApp = 'Notes'
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation,
      readForegroundApp: async () => ({ appName: foregroundApp, windowTitle: foregroundApp }),
    })
    const sessionGrant = defineInvoke(chat.context, sessionApprovalGrant)
    const sessionId = 'session-computer-auto'
    const preview = await defineInvoke(chat.context, sessionApprovalGrantPreview)({ sessionId, lane: 'computer_use', mode: 'auto' })
    expect(preview).toEqual({ token: expect.any(String), appName: 'Notes' })
    const token = preview && 'token' in preview ? preview.token : undefined
    // The owner agreed to Notes. Another app in front before the grant does not change that scope.
    foregroundApp = 'Safari'
    await expect(sessionGrant({ sessionId, lane: 'computer_use', mode: 'auto', token })).resolves.toBe('auto')
    expect(presentConfirmation).not.toHaveBeenCalled()
    expect(actions.autoGrant('computer_use', sessionId, runtime.window.webContents.id)?.frozenAppName).toBe('Notes')
    await main.dispose()
  })

  it('stores multi-app task scope when allowedApps are non-denied and rejects denied apps in allowedApps', async () => {
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const actions = new PendingActionManager()
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation: vi.fn(async () => true),
      readForegroundApp: async () => ({ appName: 'Notes', windowTitle: 'Notes' }),
    })
    const previewInvoke = defineInvoke(chat.context, sessionApprovalGrantPreview)
    const grantInvoke = defineInvoke(chat.context, sessionApprovalGrant)
    const detailsInvoke = defineInvoke(chat.context, sessionApprovalGrantDetails)

    await expect(previewInvoke({ sessionId: 'session-denied-extra', lane: 'computer_use', mode: 'auto', allowedApps: ['Google Chrome', '1Password'] })).resolves.toEqual({ unavailableReason: 'foreground_denied' })

    const preview = await previewInvoke({ sessionId: 'session-multi-app', lane: 'computer_use', mode: 'auto', allowedApps: ['Google Chrome', 'Notes'] })
    expect(preview).toEqual({ token: expect.any(String), appName: 'Notes', allowedApps: ['Notes', 'Google Chrome'] })
    const token = preview && 'token' in preview ? preview.token : undefined
    await expect(grantInvoke({ sessionId: 'session-multi-app', lane: 'computer_use', mode: 'auto', token })).resolves.toBe('auto')
    expect(actions.autoGrant('computer_use', 'session-multi-app', runtime.window.webContents.id)?.allowedApps).toEqual(['Notes', 'Google Chrome'])
    await expect(detailsInvoke({ sessionId: 'session-multi-app', lane: 'computer_use' })).resolves.toMatchObject({ mode: 'auto', appName: 'Notes', allowedApps: ['Notes', 'Google Chrome'] })
    await main.dispose()
  })

  it('exposes open non-denied apps on preview and falls back from AIRI self window to open apps', async () => {
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const actions = new PendingActionManager()
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation: vi.fn(async () => true),
      readForegroundApp: async () => ({ appName: 'electron.exe', windowTitle: 'AIRI', isSelf: true }),
      readOpenApps: async () => ['AiriDemoNotes.exe', 'AiriDemoDocs.exe'],
    })
    const previewInvoke = defineInvoke(chat.context, sessionApprovalGrantPreview)
    const preview = await previewInvoke({ sessionId: 'session-self-fallback', lane: 'computer_use', mode: 'auto' })
    expect(preview).toEqual({
      token: expect.any(String),
      appName: 'AiriDemoNotes.exe',
      availableApps: ['AiriDemoNotes.exe', 'AiriDemoDocs.exe'],
    })
    await main.dispose()
  })

  it('grants Command Auto for the workspace that it reads, and returns to Ask when it expires', async () => {
    const startedAt = 1_700_000_000_000
    const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt)
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const presentConfirmation = vi.fn<(view: ConfirmationApprovalView, signal?: AbortSignal) => Promise<boolean>>().mockResolvedValue(true)
    const actions = new PendingActionManager({ autoGrantTtlMs: 30_000 })
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation,
      readCommandWorkspace: async () => '/workspace/app',
    })
    const sessionGrant = defineInvoke(chat.context, sessionApprovalGrant)
    const sessionId = 'session-auto'
    // A remembered consent shows no preview, so Main reads the workspace when it grants.
    await expect(sessionGrant({ sessionId, lane: 'terminal', mode: 'auto' })).resolves.toBe('auto')
    expect(presentConfirmation).not.toHaveBeenCalled()
    expect(actions.autoGrant('terminal', sessionId, runtime.window.webContents.id)?.workspaceRoot).toBe('/workspace/app')
    await expect(defineInvoke(chat.context, sessionApprovalGrantDetails)({ sessionId, lane: 'terminal' })).resolves.toEqual({ mode: 'auto', expiresAt: startedAt + 30_000, workspaceRoot: '/workspace/app' })
    expect(actions.grantMode('terminal', sessionId, runtime.window.webContents.id)).toBe('auto')
    expect(actions.terminalTurboSignal(sessionId, runtime.window.webContents.id)).toBeUndefined()
    const signal = actions.autoGrant('terminal', sessionId, runtime.window.webContents.id)?.signal
    vi.spyOn(Date, 'now').mockReturnValue(startedAt + 30_000)
    await expect(defineInvoke(chat.context, sessionApprovalGrantDetails)({ sessionId, lane: 'terminal' })).resolves.toEqual({ mode: 'ask' })
    expect(signal?.aborted).toBe(true)
    await main.dispose()
    now.mockRestore()
  })

  it('asks the owner about a Computer Use change when Turbo is off', async () => {
    const { main, input, attribution, register, presentConfirmation, presentComputerUse } = fixture()
    const request = await register(input)
    presentConfirmation.mockResolvedValueOnce(true)

    await expect(presentComputerUse({
      actionId: 'pending-computer',
      requestId: request.requestId!,
      attribution: { ...attribution, toolCallId: 'computer-call' },
      serverName: 'airi-terminal',
      toolName: 'desktop_click',
      summary: 'Click the requested point.',
    })).resolves.toBe(true)
    expect(presentConfirmation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: input.sessionId,
      toolName: 'desktop_click',
    }), expect.any(AbortSignal))
    await main.dispose()
  })

  it('rejects missing, child, and destroyed frames independently of payload labels', () => {
    const frame = {}
    const sender = { id: 71, mainFrame: frame, isDestroyed: () => false }
    const options = (actual: unknown) => ({ raw: { ipcMainEvent: actual } }) as ElectronMainEmitOptions
    expect(requireMainFrameSender(options({ sender, senderFrame: frame }))).toBe(sender)
    expect(() => requireMainFrameSender()).toThrow(/main-frame/)
    expect(() => requireMainFrameSender(options({ sender, senderFrame: {} }))).toThrow(/main-frame/)
    expect(() => requireMainFrameSender(options({ sender: { ...sender, isDestroyed: () => true }, senderFrame: frame }))).toThrow(/main-frame/)
  })

  it('auto-enables bundled Terminal MCP when granting full mode, but not on ask or auto', async () => {
    const ipc = new EventEmitter()
    const main = createContext(ipc as never)
    const runtime = createWindowIpc(ipc)
    const chat = createWindowIpc(ipc)
    electron.fromWebContents.mockImplementation(sender => [runtime, chat].find(window => window.window.webContents === sender)?.window)
    const ensureBundledTerminalEnabled = vi.fn(async () => ({ enabled: true, started: true }))
    const actions = new PendingActionManager()
    setupChatRequests(main.context, actions, {
      getRuntime: () => runtime.window.webContents,
      isChatWindow: window => window === chat.window,
      presentConfirmation: vi.fn(async () => true),
      readCommandWorkspace: async () => 'F:\\airi-fork',
      readForegroundApp: async () => ({ appName: 'Notes', windowTitle: 'Notes' }),
      ensureBundledTerminalEnabled,
    })
    const grantInvoke = defineInvoke(chat.context, sessionApprovalGrant)
    const previewInvoke = defineInvoke(chat.context, sessionApprovalGrantPreview)

    await expect(grantInvoke({ sessionId: 's-auto', lane: 'terminal', mode: 'ask' })).resolves.toBe('ask')
    expect(ensureBundledTerminalEnabled).not.toHaveBeenCalled()

    const preview = await previewInvoke({ sessionId: 's-auto', lane: 'terminal', mode: 'auto' })
    const token = preview && 'token' in preview ? preview.token : undefined
    await expect(grantInvoke({ sessionId: 's-auto', lane: 'terminal', mode: 'auto', token })).resolves.toBe('auto')
    expect(ensureBundledTerminalEnabled).not.toHaveBeenCalled()

    await expect(grantInvoke({ sessionId: 's-full-term', lane: 'terminal', mode: 'full' })).resolves.toBe('full')
    expect(ensureBundledTerminalEnabled).toHaveBeenCalledTimes(1)

    await expect(grantInvoke({ sessionId: 's-full-cu', lane: 'computer_use', mode: 'full' })).resolves.toBe('full')
    expect(ensureBundledTerminalEnabled).toHaveBeenCalledTimes(2)
    await main.dispose()
  })
})
