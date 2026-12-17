import {
  getDeviceSettingValue,
  resetClientStorageMemoryForTesting,
  seedDeviceSetting,
} from '@proj-airi/stage-shared/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'

import {
  CHAT_PANEL_WIDTH_DEFAULTS,
  getChatPanelWidthBounds,
  resizeChatPanelWidth,
  resolveChatPanelWidth,
  useChatPanelWidth,
} from './use-chat-panel-width'

const STORAGE_KEY = 'layout/stage.chat-panel-width'

function setViewportWidth(width: number) {
  window.innerWidth = width
  window.dispatchEvent(new Event('resize'))
}

function createPointerEvent(type: string, options: { clientX: number, button?: number, buttons?: number }) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: options.clientX,
    button: options.button ?? 0,
    buttons: options.buttons ?? 1,
  }) as PointerEvent
  return Object.assign(event, { pointerType: 'mouse' })
}

function hasDragCursorStyleTag() {
  return [...document.head.querySelectorAll('style')].some(el => el.textContent?.includes('cursor: col-resize'))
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
    resetClientStorageMemoryForTesting()
    setViewportWidth(1440)
  })

  afterEach(() => {
    resetClientStorageMemoryForTesting()
  })

  it('ignores corrupt persisted values and falls back to the responsive default', () => {
    seedDeviceSetting(STORAGE_KEY, 'not-a-width')
    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth())!

    expect(state.panelWidth.value).toBe(540)
    scope.stop()
  })

  it('drags the handle to resize via VueUse, persists the width, and resets on double-click', async () => {
    const handle = document.createElement('div')
    document.body.append(handle)
    const handleRef = ref<HTMLElement | null>(handle)

    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth(handleRef))!

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 0, buttons: 1 }))
    await nextTick()
    expect(state.resizing.value).toBe(true)
    expect(hasDragCursorStyleTag()).toBe(true)

    window.dispatchEvent(createPointerEvent('pointermove', { clientX: 780, buttons: 1 }))
    await nextTick()
    expect(state.panelWidth.value).toBe(660)
    expect(getDeviceSettingValue(STORAGE_KEY)).toBe(660)

    window.dispatchEvent(createPointerEvent('pointerup', { clientX: 780, buttons: 0 }))
    await nextTick()
    expect(state.resizing.value).toBe(false)
    expect(hasDragCursorStyleTag()).toBe(false)

    // Shrinking the viewport clamps the rendered width without erasing the saved desktop preference.
    setViewportWidth(1024)
    await nextTick()
    expect(state.panelWidth.value).toBe(634)
    expect(getDeviceSettingValue(STORAGE_KEY)).toBe(660)

    setViewportWidth(1440)
    await nextTick()
    expect(state.panelWidth.value).toBe(660)

    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    await nextTick()
    expect(state.panelWidth.value).toBe(540)
    expect(getDeviceSettingValue(STORAGE_KEY)).toBeNull()

    scope.stop()
    handle.remove()
  })

  it('ignores secondary buttons, respects enabled=false, and cleans up the cursor style tag on dispose', async () => {
    const handle = document.createElement('div')
    document.body.append(handle)
    const handleRef = ref<HTMLElement | null>(handle)
    const enabled = ref(false)

    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth(handleRef, { enabled }))!

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 0, buttons: 1 }))
    await nextTick()
    expect(state.resizing.value).toBe(false)

    enabled.value = true
    await nextTick()

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 2, buttons: 2 }))
    await nextTick()
    expect(state.resizing.value).toBe(false)

    handle.dispatchEvent(createPointerEvent('pointerdown', { clientX: 900, button: 0, buttons: 1 }))
    await nextTick()
    expect(state.resizing.value).toBe(true)
    expect(hasDragCursorStyleTag()).toBe(true)

    scope.stop()
    expect(hasDragCursorStyleTag()).toBe(false)
    handle.remove()
  })

  it('supports keyboard separator resizing and reset via onKeyStroke', async () => {
    const handle = document.createElement('div')
    document.body.append(handle)
    const handleRef = ref<HTMLElement | null>(handle)

    const scope = effectScope()
    const state = scope.run(() => useChatPanelWidth(handleRef))!

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    expect(state.panelWidth.value).toBe(556)

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }))
    expect(state.panelWidth.value).toBe(620)

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(state.panelWidth.value).toBe(604)

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(state.panelWidth.value).toBe(360)

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(state.panelWidth.value).toBe(860)

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await nextTick()
    expect(state.panelWidth.value).toBe(540)

    scope.stop()
    handle.remove()
  })
})
