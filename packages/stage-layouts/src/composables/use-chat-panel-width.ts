import { useEventListener, useLocalStorage, useWindowSize } from '@vueuse/core'
import { computed, onScopeDispose, shallowRef } from 'vue'

/**
 * Width constraints for the wide stage chat panel, in CSS pixels.
 *
 * The panel floats on the right side of the stage with the character rail beside its left edge.
 * Bounds keep enough width for the composer and leave room on the left for the character stage.
 */
export const CHAT_PANEL_WIDTH_DEFAULTS = {
  /** Target width on wide desktop viewports before the user drags a custom width. */
  defaultWidth: 540,
  /** Narrowest width that keeps the header, bubbles, and composer readable. */
  minWidth: 360,
  /** Widest width allowed on ultrawide displays so message lines stay readable. */
  maxWidth: 860,
  /** Minimum horizontal space reserved for the character stage on the left. */
  minStageWidth: 300,
  /** Horizontal footprint outside the chat panel: character rail (56px), gap (12px), and right margin (16px). */
  railAndMarginWidth: 84,
  /** Maximum share of the viewport that a user-resized panel can occupy. */
  maxViewportRatio: 0.62,
  /** Keyboard resize step for ArrowLeft and ArrowRight. */
  keyboardStep: 16,
  /** Multiplier for Shift + Arrow keyboard resizing. */
  keyboardShiftMultiplier: 4,
} as const

export interface ChatPanelWidthBounds {
  min: number
  max: number
  defaultWidth: number
}

const STORAGE_KEY = 'ui/stage/chat-panel-width'

function parseStoredWidth(raw: string): number | null {
  if (!raw)
    return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null
}

function clampWidth(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Computes the allowed width range and responsive default for the given viewport width.
 * Falls back to the desktop default bounds when the viewport width is not positive or finite.
 */
export function getChatPanelWidthBounds(viewportWidth: number): ChatPanelWidthBounds {
  const {
    defaultWidth,
    minWidth,
    maxWidth,
    minStageWidth,
    railAndMarginWidth,
    maxViewportRatio,
  } = CHAT_PANEL_WIDTH_DEFAULTS

  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return { min: minWidth, max: defaultWidth, defaultWidth }
  }

  const maxFromStageRoom = Math.floor(viewportWidth - minStageWidth - railAndMarginWidth)
  const maxFromViewportRatio = Math.floor(viewportWidth * maxViewportRatio)
  const max = Math.max(minWidth, Math.min(maxWidth, maxFromStageRoom, maxFromViewportRatio))
  // Keep the default right-side cluster (rail + gap + panel + margin) clear of the viewport center.
  const defaultClearOfCenter = Math.floor(viewportWidth * 0.5) - railAndMarginWidth
  const responsiveDefault = Math.max(
    minWidth,
    Math.min(defaultWidth, max, defaultClearOfCenter),
  )

  return {
    min: minWidth,
    max,
    defaultWidth: responsiveDefault,
  }
}

/**
 * Resolves the rendered panel width from the persisted user preference and current viewport width.
 * Keeps invalid or unset preferences on the responsive default without overwriting storage.
 */
export function resolveChatPanelWidth(storedWidth: number | null | undefined, viewportWidth: number): number {
  const bounds = getChatPanelWidthBounds(viewportWidth)
  if (typeof storedWidth === 'number' && Number.isFinite(storedWidth) && storedWidth > 0)
    return Math.round(clampWidth(storedWidth, bounds.min, bounds.max))

  return bounds.defaultWidth
}

/**
 * Computes the next panel width after dragging the left edge by `deltaX` pixels.
 * Moving the pointer left (`deltaX < 0`) widens the right-anchored panel.
 */
export function resizeChatPanelWidth(startWidth: number, deltaX: number, viewportWidth: number): number {
  const bounds = getChatPanelWidthBounds(viewportWidth)
  if (!Number.isFinite(startWidth) || !Number.isFinite(deltaX))
    return bounds.defaultWidth

  return Math.round(clampWidth(startWidth - deltaX, bounds.min, bounds.max))
}

interface ActiveDrag {
  element: HTMLElement
  pointerId: number
  startX: number
  startWidth: number
}

/**
 * Manages the resizable width of the wide stage chat panel with local persistence, pointer drag,
 * double-click reset, and keyboard separator controls.
 */
export function useChatPanelWidth() {
  const { width: viewportWidth } = useWindowSize()
  const storedWidth = useLocalStorage<number | null>(STORAGE_KEY, null, {
    serializer: {
      read: parseStoredWidth,
      write: value => value == null ? '' : String(Math.round(value)),
    },
  })

  const bounds = computed(() => getChatPanelWidthBounds(viewportWidth.value))
  const panelWidth = computed(() => resolveChatPanelWidth(storedWidth.value, viewportWidth.value))
  const minWidth = computed(() => bounds.value.min)
  const maxWidth = computed(() => bounds.value.max)
  const resizing = shallowRef(false)

  let activeDrag: ActiveDrag | undefined
  let previousCursor: string | undefined
  let previousUserSelect: string | undefined

  function restoreDocumentDragStyles() {
    if (typeof document === 'undefined')
      return
    if (previousCursor !== undefined) {
      document.documentElement.style.cursor = previousCursor
      previousCursor = undefined
    }
    if (previousUserSelect !== undefined) {
      document.documentElement.style.userSelect = previousUserSelect
      previousUserSelect = undefined
    }
  }

  function endResize() {
    if (activeDrag?.element.hasPointerCapture?.(activeDrag.pointerId))
      activeDrag.element.releasePointerCapture(activeDrag.pointerId)
    activeDrag = undefined
    resizing.value = false
    restoreDocumentDragStyles()
  }

  function resetWidth() {
    storedWidth.value = null
  }

  function onHandlePointerDown(event: PointerEvent) {
    if (event.button !== 0)
      return
    const element = event.currentTarget
    if (!(element instanceof HTMLElement))
      return

    event.preventDefault()
    element.setPointerCapture?.(event.pointerId)
    activeDrag = {
      element,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: panelWidth.value,
    }
    resizing.value = true

    if (typeof document !== 'undefined') {
      if (previousCursor === undefined)
        previousCursor = document.documentElement.style.cursor
      if (previousUserSelect === undefined)
        previousUserSelect = document.documentElement.style.userSelect
      document.documentElement.style.cursor = 'col-resize'
      document.documentElement.style.userSelect = 'none'
    }
  }

  function onHandlePointerMove(event: PointerEvent) {
    if (!activeDrag || event.pointerId !== activeDrag.pointerId)
      return
    // Stop dragging if the button was released outside this window.
    if (event.buttons === 0) {
      endResize()
      return
    }
    storedWidth.value = resizeChatPanelWidth(
      activeDrag.startWidth,
      event.clientX - activeDrag.startX,
      viewportWidth.value,
    )
  }

  function onHandleKeyDown(event: KeyboardEvent) {
    const step = CHAT_PANEL_WIDTH_DEFAULTS.keyboardStep
      * (event.shiftKey ? CHAT_PANEL_WIDTH_DEFAULTS.keyboardShiftMultiplier : 1)

    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      storedWidth.value = resizeChatPanelWidth(panelWidth.value, -step, viewportWidth.value)
    }
    else if (event.key === 'ArrowRight') {
      event.preventDefault()
      storedWidth.value = resizeChatPanelWidth(panelWidth.value, step, viewportWidth.value)
    }
    else if (event.key === 'Home') {
      event.preventDefault()
      storedWidth.value = bounds.value.min
    }
    else if (event.key === 'End') {
      event.preventDefault()
      storedWidth.value = bounds.value.max
    }
    else if (event.key === 'Enter' || event.key === '0') {
      event.preventDefault()
      resetWidth()
    }
  }

  if (typeof window !== 'undefined')
    useEventListener(window, 'blur', endResize)

  onScopeDispose(endResize)

  return {
    panelWidth,
    minWidth,
    maxWidth,
    resizing,
    resetWidth,
    onHandlePointerDown,
    onHandlePointerMove,
    onHandlePointerUp: endResize,
    onHandleKeyDown,
  }
}
