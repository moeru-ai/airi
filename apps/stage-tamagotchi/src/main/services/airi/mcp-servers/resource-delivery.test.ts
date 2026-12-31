import { defineInvokeHandler } from '@moeru/eventa'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { electronMcpResourceUpdated } from '../../../../shared/eventa/mcp-resources'
import { createWindowIpc } from '../../../libs/electron/testing/window-ipc'
import { deliverResourceUpdate } from './resource-delivery'

const electron = vi.hoisted(() => ({ fromWebContents: vi.fn() }))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    ipcMain: new EventEmitter(),
    BrowserWindow: { fromWebContents: electron.fromWebContents },
  }
})

const update = { serverName: 'build', uri: 'build://status', contents: [{ uri: 'build://status', text: 'failed' }], revision: 1, sessionIds: ['session-a'] }

describe('deliverResourceUpdate', () => {
  beforeEach(async () => {
    const { ipcMain } = await import('electron')
    ipcMain.removeAllListeners()
  })

  it('throws when no Stage window exists', async () => {
    await expect(deliverResourceUpdate(() => undefined)(update)).rejects.toThrow('The Stage window is not available.')
  })

  it('sends the update to the Stage window only and returns its receipt', async () => {
    const { ipcMain } = await import('electron')
    const stage = createWindowIpc(ipcMain)
    const settings = createWindowIpc(ipcMain)
    electron.fromWebContents.mockReturnValue(stage.window)
    const received = vi.fn(() => ({ goneSessionIds: ['session-a'] }))
    const receivedElsewhere = vi.fn(() => ({ goneSessionIds: [] }))
    defineInvokeHandler(stage.context, electronMcpResourceUpdated, received)
    defineInvokeHandler(settings.context, electronMcpResourceUpdated, receivedElsewhere)

    await expect(deliverResourceUpdate(() => stage.window.webContents)(update)).resolves.toEqual({ goneSessionIds: ['session-a'] })
    expect(received).toHaveBeenCalledWith(update, expect.anything())
    expect(receivedElsewhere).not.toHaveBeenCalled()
  })

  it('throws when the Stage does not answer before the deadline', async () => {
    const { ipcMain } = await import('electron')
    const stage = createWindowIpc(ipcMain)
    electron.fromWebContents.mockReturnValue(stage.window)
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    onTestFinished(() => timeout.mockRestore())
    const received = vi.fn(() => new Promise<never>(() => {}))
    defineInvokeHandler(stage.context, electronMcpResourceUpdated, received)

    const delivery = expect(deliverResourceUpdate(() => stage.window.webContents)(update)).rejects.toThrow('deadline')
    await vi.waitFor(() => expect(received).toHaveBeenCalledOnce())
    deadline.abort(new Error('deadline'))
    await delivery
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
  })

  it('throws when the receipt is invalid', async () => {
    const { ipcMain } = await import('electron')
    const stage = createWindowIpc(ipcMain)
    electron.fromWebContents.mockReturnValue(stage.window)
    defineInvokeHandler(stage.context, electronMcpResourceUpdated, () => ({}) as never)

    await expect(deliverResourceUpdate(() => stage.window.webContents)(update)).rejects.toThrow('goneSessionIds')
  })
})
