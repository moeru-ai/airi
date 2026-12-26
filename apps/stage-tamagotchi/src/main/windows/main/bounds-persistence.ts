import type { BrowserWindow, Rectangle } from 'electron'

import type { DisplayArea } from '../../../shared/utils/electron/display'

import { onWindowClosed } from '@proj-airi/electron-vueuse/main'

export interface MainWindowSavedBoundsInput {
  x?: number
  y?: number
  width?: number
  height?: number
}

export function resolveSavedMainWindowBounds(
  config: MainWindowSavedBoundsInput | undefined,
): Rectangle | undefined {
  if (!config)
    return undefined

  const { x, y, width, height } = config
  if (
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width)
    || typeof height !== 'number' || !Number.isFinite(height)
  ) {
    return undefined
  }

  const roundedWidth = Math.round(width)
  const roundedHeight = Math.round(height)
  if (roundedWidth <= 0 || roundedHeight <= 0)
    return undefined

  return {
    x: Math.round(x) || 0,
    y: Math.round(y) || 0,
    width: roundedWidth,
    height: roundedHeight,
  }
}

export function intersectsAnyDisplayWorkArea(
  bounds: Rectangle,
  displays: readonly Pick<DisplayArea, 'workArea'>[],
): boolean {
  return displays.some(({ workArea }) => {
    const left = Math.max(bounds.x, workArea.x)
    const top = Math.max(bounds.y, workArea.y)
    const right = Math.min(bounds.x + bounds.width, workArea.x + workArea.width)
    const bottom = Math.min(bounds.y + bounds.height, workArea.y + workArea.height)
    return right > left && bottom > top
  })
}

function boundsEqual(a: Rectangle, b: Rectangle): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/**
 * Persists main-window bounds only after startup restoration settles.
 *
 * Provisional `resize` and `move` events emitted before `ready-to-show`, or
 * during initial show and bounds restore, do not overwrite saved bounds.
 */
export function setupMainWindowBoundsPersistence(options: {
  window: BrowserWindow
  savedBounds?: Rectangle
  getDisplays: () => readonly Pick<DisplayArea, 'workArea'>[]
  canPersist?: () => boolean
  onReadyToShow?: () => void
  onPersist: (bounds: Rectangle) => void
}): void {
  const { window, savedBounds, getDisplays, canPersist, onReadyToShow, onPersist } = options
  let settled = false
  let lastPersistedBounds = savedBounds

  const handleBoundsChange = () => {
    if (!settled || window.isDestroyed() || window.isMinimized())
      return
    if (canPersist && !canPersist())
      return

    const currentBounds = resolveSavedMainWindowBounds(window.getBounds())
    if (!currentBounds)
      return
    if (lastPersistedBounds && boundsEqual(currentBounds, lastPersistedBounds))
      return

    lastPersistedBounds = currentBounds
    onPersist(currentBounds)
  }

  const handleReadyToShow = () => {
    if (window.isDestroyed())
      return

    onReadyToShow?.()

    if (!window.isDestroyed() && savedBounds && intersectsAnyDisplayWorkArea(savedBounds, getDisplays())) {
      const currentBounds = window.getBounds()
      if (!boundsEqual(currentBounds, savedBounds)) {
        window.setBounds(savedBounds)
      }
    }

    settled = true
  }

  window.on('resize', handleBoundsChange)
  window.on('move', handleBoundsChange)
  window.once('ready-to-show', handleReadyToShow)

  onWindowClosed(window, () => {
    window.off('resize', handleBoundsChange)
    window.off('move', handleBoundsChange)
    window.off('ready-to-show', handleReadyToShow)
  })
}
