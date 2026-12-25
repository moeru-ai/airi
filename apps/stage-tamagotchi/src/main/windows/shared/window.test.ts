import type { BrowserWindow } from 'electron'

import { shell } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { protectPrivilegedWindowNavigation, resizeBoundsByDelta, setAppLinkRouteOpener, setWindowAlwaysOnTop } from './window'

const mocks = vi.hoisted(() => ({
  isMacOS: false,
  isWindows: false,
}))

vi.mock('electron', () => ({
  shell: {
    openExternal: vi.fn(),
  },
  BrowserWindow: vi.fn(),
}))

vi.mock('std-env', () => ({
  get isMacOS() {
    return mocks.isMacOS
  },
  get isWindows() {
    return mocks.isWindows
  },
}))

vi.mock('../../services/electron', () => ({
  createAppService: vi.fn(),
  createAppVersionService: vi.fn(),
  createPowerMonitorService: vi.fn(),
  createScreenService: vi.fn(),
  createSystemPreferencesService: vi.fn(),
  createWindowService: vi.fn(),
}))

describe('setWindowAlwaysOnTop', () => {
  it('disables always-on-top when flag is false', () => {
    const window = {
      setAlwaysOnTop: vi.fn(),
    }

    setWindowAlwaysOnTop(window, false)

    expect(window.setAlwaysOnTop).toHaveBeenCalledWith(false)
  })

  it('applies standard always-on-top on Linux', () => {
    mocks.isMacOS = false
    mocks.isWindows = false

    const window = {
      setAlwaysOnTop: vi.fn(),
    }

    setWindowAlwaysOnTop(window, true)

    expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true)
  })

  it('applies screen-saver level and relative offset on macOS', () => {
    mocks.isMacOS = true
    mocks.isWindows = false

    const window = {
      setAlwaysOnTop: vi.fn(),
    }

    setWindowAlwaysOnTop(window, true, 1)

    expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver', 1)
  })

  it('applies screen-saver level and relative offset on Windows', () => {
    mocks.isMacOS = false
    mocks.isWindows = true

    const window = {
      setAlwaysOnTop: vi.fn(),
    }

    setWindowAlwaysOnTop(window, true, 2)

    expect(window.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver', 2)
  })
})

describe('resizeBoundsByDelta', () => {
  it('keeps the opposite corner still while a corner grip is dragged', () => {
    const bounds = { x: 100, y: 100, width: 400, height: 500 }

    expect(resizeBoundsByDelta(bounds, { deltaX: -20, deltaY: -30, direction: 'nw' }))
      .toEqual({ x: 80, y: 70, width: 420, height: 530 })
    expect(resizeBoundsByDelta(bounds, { deltaX: 20, deltaY: 30, direction: 'se' }))
      .toEqual({ x: 100, y: 100, width: 420, height: 530 })
  })

  it('stops at the minimum size and keeps the opposite edges still', () => {
    const bounds = { x: 100, y: 100, width: 400, height: 500 }

    expect(resizeBoundsByDelta(bounds, { deltaX: 1000, deltaY: 1000, direction: 'nw', minWidth: 300, minHeight: 250 }))
      .toEqual({ x: 200, y: 350, width: 300, height: 250 })
  })
})

describe('protectPrivilegedWindowNavigation', () => {
  function guardedWindow() {
    let openHandler: ((details: { url: string }) => { action: string }) | undefined
    const window = {
      webContents: {
        setWindowOpenHandler: vi.fn((handler: typeof openHandler) => {
          openHandler = handler
        }),
        on: vi.fn(),
        getURL: vi.fn(() => 'file:///index.html'),
      },
    }
    protectPrivilegedWindowNavigation(window as unknown as BrowserWindow)
    return { openUrl: (url: string) => openHandler?.({ url }) }
  }

  beforeEach(() => {
    vi.mocked(shell.openExternal).mockClear()
  })

  it('opens an app link inside AIRI', () => {
    const openRoute = vi.fn()
    setAppLinkRouteOpener(openRoute)

    const result = guardedWindow().openUrl('https://airi.moeru.ai/settings/flux')

    expect(result).toEqual({ action: 'deny' })
    expect(openRoute).toHaveBeenCalledWith('/settings/flux')
    expect(shell.openExternal).not.toHaveBeenCalled()
  })

  it('opens other links in the system browser', () => {
    const openRoute = vi.fn()
    setAppLinkRouteOpener(openRoute)

    guardedWindow().openUrl('https://airi.moeru.ai/docs/')

    expect(openRoute).not.toHaveBeenCalled()
    expect(shell.openExternal).toHaveBeenCalledWith('https://airi.moeru.ai/docs/')
  })
})
