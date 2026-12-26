import type { MaybeRefOrGetter } from 'vue'

import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { onKeyStroke, useDraggable, useEventListener, useStyleTag, useWindowSize } from '@vueuse/core'
import { computed, toValue, watch } from 'vue'

/**
 * Width constraints for the wide stage chat panel, in CSS pixels.
 *
 * The panel sits on the right side of the stage with the character rail beside its left edge.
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

const STORAGE_KEY = defineDeviceSetting('stage', 'chat-panel-width')
const RESIZE_KEYS = ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', '0']

function parseStoredWidth(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '')
    return null
  const parsed = typeof raw === 'number' ? raw : Number(raw)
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
  // Keep the default right-side cluster (rail + gap + panel + margin) within the right half of the viewport.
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

/**
 * Manages the resizable width of the wide stage chat panel with VueUse (`useDraggable`,
 * `useWindowSize`, `useStyleTag`, and `onKeyStroke`) and `useDeviceSetting`.
 */
export function useChatPanelWidth(
  handle?: MaybeRefOrGetter<HTMLElement | null | undefined>,
  options?: { enabled?: MaybeRefOrGetter<boolean> },
) {
  const enabled = computed(() => toValue(options?.enabled) ?? true)
  const { width: viewportWidth } = useWindowSize()
  const storedWidth = useDeviceSetting<number | null>(STORAGE_KEY, null, {
    deserialize: parseStoredWidth,
    serialize: value => value == null ? null : Math.round(value),
  })

  const bounds = computed(() => getChatPanelWidthBounds(viewportWidth.value))
  const panelWidth = computed(() => resolveChatPanelWidth(storedWidth.value, viewportWidth.value))
  const minWidth = computed(() => bounds.value.min)
  const maxWidth = computed(() => bounds.value.max)

  function resetWidth() {
    storedWidth.value = null
  }

  let dragStartX = 0
  let dragStartWidth = 0

  const { isDragging: resizing } = useDraggable(handle ?? null, {
    axis: 'x',
    buttons: [0],
    preventDefault: true,
    disabled: () => !enabled.value,
    onStart(_position, event) {
      dragStartX = event.clientX
      dragStartWidth = panelWidth.value
    },
    onMove(_position, event) {
      storedWidth.value = resizeChatPanelWidth(
        dragStartWidth,
        event.clientX - dragStartX,
        viewportWidth.value,
      )
    },
  })

  const { load: lockDragCursor, unload: unlockDragCursor } = useStyleTag(
    ':root, :root * { cursor: col-resize !important; user-select: none !important; }',
    { immediate: false },
  )
  watch(resizing, active => active ? lockDragCursor() : unlockDragCursor())

  useEventListener(handle, 'dblclick', () => {
    if (enabled.value)
      resetWidth()
  })

  onKeyStroke(RESIZE_KEYS, (event) => {
    if (!enabled.value)
      return
    event.preventDefault()

    const step = CHAT_PANEL_WIDTH_DEFAULTS.keyboardStep
      * (event.shiftKey ? CHAT_PANEL_WIDTH_DEFAULTS.keyboardShiftMultiplier : 1)

    if (event.key === 'ArrowLeft')
      storedWidth.value = resizeChatPanelWidth(panelWidth.value, -step, viewportWidth.value)
    else if (event.key === 'ArrowRight')
      storedWidth.value = resizeChatPanelWidth(panelWidth.value, step, viewportWidth.value)
    else if (event.key === 'Home')
      storedWidth.value = bounds.value.min
    else if (event.key === 'End')
      storedWidth.value = bounds.value.max
    else
      resetWidth()
  }, { target: handle })

  return {
    panelWidth,
    minWidth,
    maxWidth,
    resizing,
    resetWidth,
  }
}
