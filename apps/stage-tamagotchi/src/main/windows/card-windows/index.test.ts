import type { I18n } from '../../libs/i18n'
import type { ServerChannel } from '../../services/airi/channel-server'

import { defineInvoke, defineInvokeHandler } from '@moeru/eventa'
import { BrowserWindow, ipcMain } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'

import { electronCardWindowDraw, electronCardWindowFit, electronCardWindowMounted, electronCardWindowsOpen } from '../../../shared/eventa'
import { createWindowIpc } from '../../libs/electron/testing/window-ipc'
import { setupCardWindows } from './index'

vi.mock('electron', async () => ({
  app: {},
  ipcMain: new (await import('node:events')).EventEmitter(),
  BrowserWindow: Object.assign(vi.fn(), { fromWebContents: vi.fn() }),
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }) },
}))

vi.mock('../shared/window', () => ({
  transparentWindowConfig: vi.fn(),
  protectPrivilegedWindowNavigation: vi.fn(),
  setupBaseWindowElectronInvokes: vi.fn(),
}))

vi.mock('../../libs/electron/location', () => ({
  baseUrl: vi.fn(),
  getRendererRoot: vi.fn(),
  getPreloadPath: vi.fn(),
  withHashRoute: vi.fn(),
  load: (window: BrowserWindow) => window.loadURL('about:blank'),
}))

beforeEach(() => {
  ipcMain.removeAllListeners()
  setupCardWindows({ serverChannel: {} as ServerChannel, i18n: {} as I18n })
})

function connectCard() {
  const chat = createWindowIpc(ipcMain)
  const { window, context } = createWindowIpc(ipcMain)
  const fit = defineInvoke(context, electronCardWindowFit)
  const setBounds = vi.fn()
  Object.assign(window.webContents, { getZoomFactor: () => 1 })
  Object.assign(window, {
    loadURL: defineInvoke(context, electronCardWindowMounted),
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    setBounds,
    setVisibleOnAllWorkspaces: vi.fn(),
    setFullScreenable: vi.fn(),
    setWindowButtonVisibility: vi.fn(),
    center: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    close: () => window.emit('closed'),
  })
  function createWindow() {
    return window
  }
  vi.mocked(BrowserWindow).mockImplementation(createWindow)
  defineInvokeHandler(context, electronCardWindowDraw, async () => {
    await fit({ height: 200 })
    return true
  })
  const home = { sessionId: 'session', messageId: 'reply', partId: 'slice:0' }
  const open = defineInvoke(chat.context, electronCardWindowsOpen)
  return { open: (width: number) => open({ home, width }), fit, setBounds }
}

it.each([0, Number.NaN, Number.POSITIVE_INFINITY])('rejects width %s and lets the same card retry', async (width) => {
  const { open, setBounds } = connectCard()
  await expect(open(width)).rejects.toThrow('Card width must be finite and positive')
  expect(setBounds).not.toHaveBeenCalled()
  await open(320)
  expect(setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 344, height: 256 })
})

it.each([0, Number.NaN])('keeps the last scale when a vertical pull reports height %s', async (height) => {
  const { open, fit, setBounds } = connectCard()
  await open(320)
  await fit({ height, pull: { direction: 's', deltaX: 0, deltaY: 16 } })
  await fit({ height: 240 })
  expect(setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 344, height: 296 })
  expect(setBounds).toHaveBeenCalledTimes(2)
})
