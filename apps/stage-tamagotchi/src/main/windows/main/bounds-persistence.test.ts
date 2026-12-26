import type { BrowserWindow, Rectangle } from 'electron'

import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { intersectsAnyDisplayWorkArea, resolveSavedMainWindowBounds, setupMainWindowBoundsPersistence } from './bounds-persistence'

function createFakeWindow(initialBounds: Rectangle, options?: { emitOnSetBounds?: boolean }) {
  let bounds = { ...initialBounds }
  let destroyed = false
  let minimized = false

  const emitter = new EventEmitter()
  const setBounds = vi.fn((next: Rectangle) => {
    bounds = { ...next }
    if (options?.emitOnSetBounds) {
      emitter.emit('resize')
      emitter.emit('move')
    }
  })

  const window = Object.assign(emitter, {
    getBounds: vi.fn(() => ({ ...bounds })),
    setBounds,
    isDestroyed: vi.fn(() => destroyed),
    isMinimized: vi.fn(() => minimized),
  })
  const browserWindow: BrowserWindow = window as never

  return {
    window,
    browserWindow,
    setCurrentBounds(next: Rectangle) {
      bounds = { ...next }
    },
    setDestroyed(value: boolean) {
      destroyed = value
    },
    setMinimized(value: boolean) {
      minimized = value
    },
  }
}

describe('setupMainWindowBoundsPersistence', () => {
  const primaryDisplay = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } }

  // ROOT CAUSE:
  //
  // The main window attached `resize` and `move` listeners before `ready-to-show`
  // settled. Native startup events on Windows emitted provisional +4px bounds
  // and immediately overwrote saved bounds in `app-config.json`.
  it('suppresses provisional resize and move events before ready-to-show and restores drifted saved bounds', () => {
    const savedBounds = { x: 100, y: 120, width: 216, height: 155 }
    const driftedBounds = { x: 100, y: 120, width: 220, height: 159 }
    const fake = createFakeWindow(driftedBounds, { emitOnSetBounds: true })
    const onPersist = vi.fn()
    const onReadyToShow = vi.fn(() => {
      // Simulate native show triggering another provisional resize before restore runs.
      fake.setCurrentBounds({ x: 100, y: 120, width: 222, height: 161 })
      fake.window.emit('resize')
    })

    setupMainWindowBoundsPersistence({
      window: fake.browserWindow,
      savedBounds,
      getDisplays: () => [primaryDisplay],
      onReadyToShow,
      onPersist,
    })

    // Provisional geometry events before ready-to-show must not overwrite saved bounds.
    fake.window.emit('resize')
    fake.window.emit('move')
    expect(onPersist).not.toHaveBeenCalled()

    // ready-to-show reveals the window and restores saved bounds without persisting.
    fake.window.emit('ready-to-show')
    expect(onReadyToShow).toHaveBeenCalledTimes(1)
    expect(fake.window.setBounds).toHaveBeenCalledExactlyOnceWith(savedBounds)
    expect(onPersist).not.toHaveBeenCalled()

    // User resize and move after settle persist normally.
    const resizedBounds = { x: 100, y: 120, width: 320, height: 240 }
    fake.setCurrentBounds(resizedBounds)
    fake.window.emit('resize')
    expect(onPersist).toHaveBeenCalledExactlyOnceWith(resizedBounds)

    const movedBounds = { x: 260, y: 180, width: 320, height: 240 }
    fake.setCurrentBounds(movedBounds)
    fake.window.emit('move')
    expect(onPersist).toHaveBeenCalledTimes(2)
    expect(onPersist).toHaveBeenLastCalledWith(movedBounds)

    fake.window.emit('closed')
  })

  it('does not force-restore saved bounds when their display is disconnected', () => {
    const offscreenSavedBounds = { x: 2500, y: 200, width: 216, height: 155 }
    const fallbackBounds = { x: 100, y: 100, width: 216, height: 155 }
    const fake = createFakeWindow(fallbackBounds)
    const onPersist = vi.fn()

    setupMainWindowBoundsPersistence({
      window: fake.browserWindow,
      savedBounds: offscreenSavedBounds,
      getDisplays: () => [primaryDisplay],
      onPersist,
    })

    fake.window.emit('ready-to-show')
    expect(fake.window.setBounds).not.toHaveBeenCalled()
    expect(onPersist).not.toHaveBeenCalled()

    fake.window.emit('move')
    expect(onPersist).toHaveBeenCalledExactlyOnceWith(fallbackBounds)

    fake.window.emit('closed')
  })

  it('skips persistence while canPersist returns false or the window is minimized', () => {
    const fake = createFakeWindow({ x: 50, y: 60, width: 450, height: 600 })
    const onPersist = vi.fn()
    let fullscreen = false

    setupMainWindowBoundsPersistence({
      window: fake.browserWindow,
      getDisplays: () => [primaryDisplay],
      canPersist: () => !fullscreen,
      onPersist,
    })

    fake.window.emit('ready-to-show')

    fullscreen = true
    fake.setCurrentBounds({ x: 0, y: 0, width: 1920, height: 1040 })
    fake.window.emit('resize')
    expect(onPersist).not.toHaveBeenCalled()

    fullscreen = false
    fake.setMinimized(true)
    fake.setCurrentBounds({ x: -32000, y: -32000, width: 160, height: 28 })
    fake.window.emit('move')
    expect(onPersist).not.toHaveBeenCalled()

    fake.setMinimized(false)
    const normalBounds = { x: 140, y: 160, width: 450, height: 600 }
    fake.setCurrentBounds(normalBounds)
    fake.window.emit('move')
    expect(onPersist).toHaveBeenCalledExactlyOnceWith(normalBounds)

    fake.window.emit('closed')
  })

  it('removes listeners when the window closes', () => {
    const fake = createFakeWindow({ x: 50, y: 60, width: 450, height: 600 })
    const onPersist = vi.fn()

    setupMainWindowBoundsPersistence({
      window: fake.browserWindow,
      getDisplays: () => [primaryDisplay],
      onPersist,
    })

    fake.window.emit('closed')

    expect(fake.window.listenerCount('resize')).toBe(0)
    expect(fake.window.listenerCount('move')).toBe(0)
    expect(fake.window.listenerCount('ready-to-show')).toBe(0)
  })
})

describe('resolveSavedMainWindowBounds and intersectsAnyDisplayWorkArea', () => {
  it('rejects missing, non-finite, or non-positive bounds', () => {
    expect(resolveSavedMainWindowBounds(undefined)).toBeUndefined()
    expect(resolveSavedMainWindowBounds({ x: 10, y: 20, width: 0, height: 155 })).toBeUndefined()
    expect(resolveSavedMainWindowBounds({ x: 10, y: 20, width: 216, height: -1 })).toBeUndefined()
    expect(resolveSavedMainWindowBounds({ x: Number.NaN, y: 20, width: 216, height: 155 })).toBeUndefined()
    expect(resolveSavedMainWindowBounds({ x: 10.4, y: -0, width: 216.2, height: 154.8 })).toEqual({
      x: 10,
      y: 0,
      width: 216,
      height: 155,
    })
  })

  it('checks display work-area intersection accurately', () => {
    const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
    expect(intersectsAnyDisplayWorkArea({ x: 100, y: 100, width: 216, height: 155 }, displays)).toBe(true)
    expect(intersectsAnyDisplayWorkArea({ x: 1920, y: 100, width: 216, height: 155 }, displays)).toBe(false)
    expect(intersectsAnyDisplayWorkArea({ x: -216, y: 100, width: 216, height: 155 }, displays)).toBe(false)
    expect(intersectsAnyDisplayWorkArea({ x: -100, y: 100, width: 216, height: 155 }, displays)).toBe(true)
  })
})
