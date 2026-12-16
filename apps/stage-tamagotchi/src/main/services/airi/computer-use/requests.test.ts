import type { ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { BrowserWindow } from 'electron'

import type { ConfirmationApprovalView } from '../../../../shared/eventa/terminal-approval'

import { EventEmitter } from 'node:events'

import { defineInvoke } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { describe, expect, it, vi } from 'vitest'

import { chatDeliveryChanged, chatRequestCancel, chatRequestFinish, chatRequestRegister, chatRequestRevokeDelivery, sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview } from '../../../../shared/eventa/terminal-approval'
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
  // https://github.com/moeru-ai/airi/pull/3803#discussion_r4903329047
  // ROOT CAUSE:
  // Pinia copies the history to both chat windows. The Host now confirms each call over their private Eventa channels.
  it('sends only confirmed delivery to both chat windows and revokes it when Stage reloads', async () => {
    const { main, runtime, chat, floating, other, actions, input, register } = fixture()
    const received = [chat, floating, runtime, other].map(({ context }) => {
      const listener = vi.fn()
      context.on(chatDeliveryChanged, ({ body }) => listener(body))
      return listener
    })
    const finish = defineInvoke(runtime.context, chatRequestFinish)
    const { sessionId, turnId } = input
    const call = { index: 0, callId: 'call', invocationId: 'invocation', executionId: 'execution', hasImage: true }
    for (const scenario of ['absent', 'mismatch', 'duplicate', 'cancelled', 'expired', 'live']) {
      const requestId = (await register(input)).requestId!
      const delivery = { sessionId, turnId, requestId, replyId: 'reply', calls: [call] }
      const receipt = { sessionId, turnId, requestId, toolCallId: call.callId, executionId: scenario === 'mismatch' ? 'other' : call.executionId }
      if (scenario !== 'absent')
        actions.recordDelivery(receipt, runtime.window.webContents.id)
      if (scenario === 'duplicate')
        actions.recordDelivery(receipt, runtime.window.webContents.id)
      await expect(defineInvoke(other.context, chatRequestFinish)({ requestId, delivery })).rejects.toThrow(/source/)
      if (scenario === 'cancelled') {
        await defineInvoke(runtime.context, chatRequestCancel)({ requestId })
        await expect(finish({ requestId, delivery })).rejects.toThrow(/source/)
        continue
      }
      if (scenario === 'expired') {
        const { expiresAt } = actions.validateRequest(requestId, { sessionId, turnId, senderWebContentsId: runtime.window.webContents.id })
        const now = vi.spyOn(Date, 'now').mockReturnValue(expiresAt)
        try {
          await expect(finish({ requestId, delivery })).resolves.toBe(false)
        }
        finally {
          now.mockRestore()
        }
        continue
      }
      await expect(finish({ requestId, delivery })).resolves.toBe(scenario === 'live')
      if (scenario === 'live') {
        await defineInvoke(other.context, chatRequestRevokeDelivery)({ requestId })
        for (const listener of received.slice(0, 2))
          expect(listener.mock.calls).toEqual([[delivery]])
        await defineInvoke(runtime.context, chatRequestRevokeDelivery)({ requestId })
        runtime.window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
        for (const listener of received.slice(0, 2))
          expect(listener.mock.calls).toEqual([[delivery], [{ requestId }], [{}]])
      }
    }
    expect(received[2]).not.toHaveBeenCalled()
    expect(received[3]).not.toHaveBeenCalled()
    await main.dispose()
  })

  // https://github.com/moeru-ai/airi/pull/3803
  // ROOT CAUSE:
  // A fullscreen Stage is also a chat window. A follower event can replace its local receipt.
  // Main now excludes Stage and revokes receipts in their original follower windows.
  it('keeps a fullscreen Runtime out of the follower receipt broadcast', async () => {
    const { main, runtime, chat, actions, input, register, isChatWindow } = fixture()
    isChatWindow.mockImplementation(window => window === runtime.window || window === chat.window)
    const runtimeDelivery = vi.fn()
    const chatDelivery = vi.fn()
    runtime.context.on(chatDeliveryChanged, ({ body }) => runtimeDelivery(body))
    chat.context.on(chatDeliveryChanged, ({ body }) => chatDelivery(body))
    const requestId = (await register(input)).requestId!
    const { sessionId, turnId } = input
    const call = { index: 0, callId: 'call', invocationId: 'invocation', executionId: 'execution', hasImage: false }
    const delivery = { sessionId, turnId, requestId, replyId: 'reply', calls: [call] }
    actions.recordDelivery({ sessionId, turnId, requestId, toolCallId: call.callId, executionId: call.executionId }, runtime.window.webContents.id)

    await expect(defineInvoke(runtime.context, chatRequestFinish)({ requestId, delivery })).resolves.toBe(true)
    expect(runtimeDelivery).not.toHaveBeenCalled()
    expect(chatDelivery.mock.calls).toEqual([[delivery]])

    isChatWindow.mockReturnValue(false)
    await defineInvoke(runtime.context, chatRequestRevokeDelivery)({ requestId })
    expect(runtimeDelivery).not.toHaveBeenCalled()
    expect(chatDelivery.mock.calls).toEqual([[delivery], [{ requestId }]])
    await main.dispose()
  })

  it('clears the followers without reading webContents from the destroyed Stage window', async () => {
    const { main, runtime, getRuntime, chat, register, input } = fixture()
    const cleared = vi.fn()
    chat.context.on(chatDeliveryChanged, ({ body }) => cleared(body))
    await register(input)
    getRuntime.mockImplementation(() => {
      throw new Error('Object has been destroyed')
    })
    runtime.window.webContents.emit('destroyed')
    expect(cleared).toHaveBeenCalledWith({})
    await main.dispose()
  })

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
})
