import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { effectScope, nextTick } from 'vue'

import {
  CHAT_PANEL_WIDTH_DEFAULTS,
  getChatPanelWidthBounds,
  resizeChatPanelWidth,
  resolveChatPanelWidth,
  useChatPanelWidth,
} from './use-chat-panel-width'

const STORAGE_KEY = 'ui/stage/chat-panel-width'

function setViewportWidth(width: number) {
  window.innerWidth = width
  window.dispatchEvent(new Event('resize'))
}

function createPointerEvent(type: string, options: { clientX: number, button?: number, buttons?: number, pointerId?: number }) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: options.clientX,
    button: options.button ?? 0,
    buttons: options.buttons ?? 1,
  }) as PointerEvent
  return Object.assign(event, { pointerId: options.pointerId ?? 1 })
}

describe('chat panel width calculations', () => {
  it('uses the 540px default on wide desktop screens and keeps stage room on medium screens', () => {
    expect(getChatPanelWidthBounds(1920)).toEqual({ min: 360, max: 860, defaultWidth: 540 })
    expect(getChatPanelWidthBounds(1440)).toEqual({ min: 360, max: 860, defaultWidth: 540 })
    expect(getChatPanelWidthBounds(1280)).toEqual({ min: 360, max: 793, defaultWidth: 540 })
    expect(getChatPanelWidthBounds(1024)).toEqual({ min: 360, max: 634, defaultWidth: 428 })
    expect(getChatPanelWidthBounds(768)).toEqual({ min: 360, max: 384, defaultWidth: 360 })
  })

  it('falls back to safe bounds when viewport width is not positive or finite', () => {
    expect(getChatPanelWidthBounds(0)).toEqual({
      min: CHAT_PANEL_WIDTH_DEFAULTS.minWidth,
      max: CHAT_PANEL_WIDTH_DEFAULTS.defaultWidth,
      defaultWidth: CHAT_PANEL_WIDTH_DEFAULTS.defaultWidth,
    })
    expect(getChatPanelWidthBounds(Number.NaN)).toEqual({
      min: CHAT_PANEL_WIDTH_DEFAULTS.minWidth,
      max: CHAT_PANEL_WIDTH_DEFAULTS.defaultWidth,
      defaultWidth: CHAT_PANEL_WIDTH_DEFAULTS.defaultWidth,
    })
  })

  it('clamps stored width to the active viewport bounds without rejecting saved desktop preferences', () => {
    expect(resolveChatPanelWidth(null, 1440)).toBe(540)
    expect(resolveChatPanelWidth(undefined, 1024)).toBe(428)
    expect(resolveChatPanelWidth(Number.NaN, 1440)).toBe(540)
    expect(resolveChatPanelWidth(-100, 1440)).toBe(540)
    expect(resolveChatPanelWidth(720, 1440)).toBe(720)
    expect(resolveChatPanelWidth(720, 1024)).toBe(634)
    expect(resolveChatPanelWidth(200, 1440)).toBe(360)
  })

  it('widens on leftward drag and narrows on rightward drag within viewport bounds', () => {
    expect(resizeChatPanelWidth(540, -100, 1440)).toBe(640)
    expect(resizeChatPanelWidth(540, 80, 1440)).toBe(460)
    expect(resizeChatPanelWidth(540, -600, 1440)).toBe(860)
    expect(resizeChatPanelWidth(540, 400, 1440)).toBe(360)
    expect(resizeChatPanelWidth(540, Number.NaN, 1440)).toBe(540)
  })
})

describe('useChatPanelWidth', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.style.cursor = ''
    document.documentElement.style.userSelect = ''
    setViewportWidth(1440)
  })

  afterEach(() => {
    localStorage.clear()
    document.documentElement.style.cursor = ''
    document.documentElement.style.userSelect = ''
  })

  it('ignores corrupt persisted values and falls back to the responsive default', () => {
    localStorage.setItem(STORAGE_KEY, 'not-a-width')
    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth())!

    expect(state.panelWidth.value).toBe(540)
    scope.stop()
  })

  it('drags the left edge to resize, persists the width, and resets on double-click reset', async () => {
    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth())!
    const handle = document.createElement('div')
    handle.addEventListener('pointerdown', event => state.onHandlePointerDown(event as PointerEvent))
    handle.addEventListener('pointermove', event => state.onHandlePointerMove(event as PointerEvent))
    handle.addEventListener('pointerup', () => state.onHandlePointerUp())

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 0, buttons: 1 }))

    expect(state.resizing.value).toBe(true)
    expect(document.documentElement.style.cursor).toBe('col-resize')
    expect(document.documentElement.style.userSelect).toBe('none')

    handle.dispatchEvent(createPointerEvent('pointermove', { clientX: 780, buttons: 1 }))
    await nextTick()
    expect(state.panelWidth.value).toBe(660)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('660')

    handle.dispatchEvent(createPointerEvent('pointerup', { clientX: 780, buttons: 0 }))
    expect(state.resizing.value).toBe(false)
    expect(document.documentElement.style.cursor).toBe('')
    expect(document.documentElement.style.userSelect).toBe('')

    // Shrinking the viewport clamps the rendered width without erasing the saved desktop preference.
    setViewportWidth(1024)
    await nextTick()
    expect(state.panelWidth.value).toBe(634)
    expect(localStorage.getItem(STORAGE_KEY)).toBe('660')

    setViewportWidth(1440)
    await nextTick()
    expect(state.panelWidth.value).toBe(660)

    state.resetWidth()
    await nextTick()
    expect(state.panelWidth.value).toBe(540)
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()

    scope.stop()
  })

  it('ignores secondary mouse buttons and ends a drag on blur or scope disposal', () => {
    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth())!
    const handle = document.createElement('div')
    handle.addEventListener('pointerdown', event => state.onHandlePointerDown(event as PointerEvent))

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 2, buttons: 2 }))
    expect(state.resizing.value).toBe(false)

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 0, buttons: 1 }))
    expect(state.resizing.value).toBe(true)

    window.dispatchEvent(new Event('blur'))
    expect(state.resizing.value).toBe(false)
    expect(document.documentElement.style.cursor).toBe('')

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 0, buttons: 1 }))
    scope.stop()
    expect(document.documentElement.style.cursor).toBe('')
    expect(document.documentElement.style.userSelect).toBe('')
  })

  it('supports keyboard separator resizing and reset', () => {
    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth())!

    state.onHandleKeyDown(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    expect(state.panelWidth.value).toBe(556)

    state.onHandleKeyDown(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true }))
    expect(state.panelWidth.value).toBe(620)

    state.onHandleKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    expect(state.panelWidth.value).toBe(604)

    state.onHandleKeyDown(new KeyboardEvent('keydown', { key: 'Home' }))
    expect(state.panelWidth.value).toBe(360)

    state.onHandleKeyDown(new KeyboardEvent('keydown', { key: 'End' }))
    expect(state.panelWidth.value).toBe(860)

    state.onHandleKeyDown(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(state.panelWidth.value).toBe(540)

    scope.stop()
  })
})
