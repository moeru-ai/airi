import type { ResizeDirection } from '@proj-airi/electron-eventa'
import type { CardHome } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import type { Rectangle } from 'electron'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'

/** What decides the size of a card window: the height of its card, and the hand on an edge or a corner. */
export interface CardWindowFit {
  /** The height of the card at a scale of 1, in CSS pixels of the page. */
  height: number
  /** The pull of the hand, while it lasts, or the step of a key. Without one, the card keeps its scale. */
  pull?: {
    direction: ResizeDirection
    /**
     * The bounds of the window at the press, in screen pixels. A key has no press, so its step starts from the window as
     * it is. The side across from the pull stays there. If the pull reaches the end of the work area, the window grows to
     * that side instead.
     */
    from?: Rectangle
    /** The path of the hand since the press, in screen pixels. */
    deltaX: number
    deltaY: number
  }
}

/**
 * Subscribes the window that sends it to `electronCardWindowsChanged`. The first list comes at once. A chat that opens
 * again in the same window connects again.
 */
export const electronCardWindowsConnect = defineInvokeEventa<void>('eventa:invoke:electron:card-windows:connect')
/** Loads a card window without showing it, so the next card opens without the load of a page. */
export const electronCardWindowsPrepare = defineInvokeEventa<void>('eventa:invoke:electron:card-windows:prepare')
/**
 * Opens a window for a card. `width` is the width of the card in the chat, in CSS pixels. A card has one window, so a
 * second request gets the window that opens or shows already. Resolves once the window shows. Rejects when no card draws
 * the part.
 */
export const electronCardWindowsOpen = defineInvokeEventa<void, { home: CardHome, width: number }>('eventa:invoke:electron:card-windows:open')
/** Closes the window of a card. The card leaves the list at once, and the window closes after its card folded. */
export const electronCardWindowsClose = defineInvokeEventa<void, CardHome>('eventa:invoke:electron:card-windows:close')
/** The cards that have a window now, by `cardPlaceKey`. */
export const electronCardWindowsChanged = defineEventa<string[]>('eventa:event:electron:card-windows:changed')

/** Tells the main process that the page of a card window can take `electronCardWindowDraw`. */
export const electronCardWindowMounted = defineInvokeEventa<void>('eventa:invoke:electron:card-window:mounted')
/**
 * Draws a card in a window that is still hidden. `width` is the width of the card in the chat. The card keeps its layout
 * at this width, at any scale. The page then fits the window to the height that the card has there. Resolves with
 * whether a card draws the part.
 */
export const electronCardWindowDraw = defineInvokeEventa<boolean, { home: CardHome, width: number }>('eventa:invoke:electron:card-window:draw')
/**
 * Tells the page to unfold its card, or to fold it. After the fold, the page closes the window. `side` is the side of the
 * chat that the card belongs to. The card unfolds out of the bottom corner on this side, and folds back into it.
 */
export const electronCardWindowShown = defineEventa<{ shown: boolean, side: 'left' | 'right' }>('eventa:event:electron:card-window:shown')
export const electronCardWindowFit = defineInvokeEventa<void, CardWindowFit>('eventa:invoke:electron:card-window:fit')
