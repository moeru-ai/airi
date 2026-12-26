import type { ResizeDirection } from '@proj-airi/electron-eventa'
import type { CardHome } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import type { CardViewValue } from '@proj-airi/stage-ui/libs/cards/view-state'
import type { Rectangle, Size } from 'electron'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'

/** What the owner changed in the view of a card, by the place of the part. It is the `CardViewState` of the card as a plain object. */
export type CardViewSnapshot = Record<string, CardViewValue>

/**
 * What decides the size of a card window: the height of its card, and the hand on an edge or a corner. Each message
 * carries all of it, so the main process needs no earlier one.
 */
export interface CardWindowFit {
  /** The height of the card at a scale of 1, in CSS pixels of the page. */
  height: number
  /** The pull of the hand, while it lasts. Without one, the card keeps its scale. */
  pull?: {
    direction: ResizeDirection
    /**
     * The bounds of the window at the press, in screen pixels. The side across from the pull stays there. If the pull
     * reaches the end of the work area, the window grows to that side instead.
     */
    from: Rectangle
    /** The path of the hand since the press, in screen pixels. */
    deltaX: number
    deltaY: number
  }
}

/** What the main process tells the chats about the cards with a window, by their keys. */
export interface CardWindowsState {
  /** The cards that have a window now. */
  out: string[]
  /**
   * The views that the chat takes now. A chat that connects gets the views of all cards that came back. Later it gets
   * the view of each card that comes back.
   */
  views: Record<string, CardViewSnapshot>
}

/**
 * Subscribes the window that sends it to `electronCardWindowsChanged`. The first state comes at once. A chat that opens
 * again in the same window connects again.
 */
export const electronCardWindowsConnect = defineInvokeEventa<void>('eventa:invoke:electron:card-windows:connect')
/** Loads a card window without showing it, so the next card opens without the load of a page. */
export const electronCardWindowsPrepare = defineInvokeEventa<void>('eventa:invoke:electron:card-windows:prepare')
/**
 * Opens a window for a card. `key` is the `cardPlaceKey` of `home`, and `size` is the size of the card in the chat, in
 * CSS pixels. While a window for the card opens, a second request waits for the first one. Resolves once the window
 * shows. Rejects when no card draws the part.
 */
export const electronCardWindowsOpen = defineInvokeEventa<void, { key: string, home: CardHome, size: Size, view: CardViewSnapshot }>('eventa:invoke:electron:card-windows:open')
/** Closes the window of a card. The card leaves the list at once, and the window closes after its card folded. */
export const electronCardWindowsClose = defineInvokeEventa<void, { key: string }>('eventa:invoke:electron:card-windows:close')
export const electronCardWindowsChanged = defineEventa<CardWindowsState>('eventa:event:electron:card-windows:changed')

/** Tells the main process that the page of a card window can take `electronCardWindowDraw`. */
export const electronCardWindowMounted = defineInvokeEventa<void>('eventa:invoke:electron:card-window:mounted')
/**
 * Draws a card in a window that is still hidden. `width` is the width of the card in the chat. The card keeps its layout
 * at this width, at any scale. Resolves with whether a card draws the part.
 */
export const electronCardWindowDraw = defineInvokeEventa<boolean, { home: CardHome, width: number, view: CardViewSnapshot }>('eventa:invoke:electron:card-window:draw')
/**
 * Tells the page to unfold its card, or to fold it. After the fold, the page closes the window. `side` is the side of the
 * chat that the card belongs to. The card unfolds out of the bottom corner on this side, and folds back into it.
 */
export const electronCardWindowShown = defineEventa<{ shown: boolean, side: 'left' | 'right' }>('eventa:event:electron:card-window:shown')
export const electronCardWindowFit = defineInvokeEventa<void, CardWindowFit>('eventa:invoke:electron:card-window:fit')
/** Takes the view of a card that came back, after a change in a chat. The chats that connect later start from it. */
export const electronCardWindowsKeepView = defineInvokeEventa<void, { key: string, view: CardViewSnapshot }>('eventa:invoke:electron:card-windows:keep-view')
/** The main process keeps the view, because the window can close and no chat has to be open then. */
export const electronCardWindowViewChanged = defineInvokeEventa<void, CardViewSnapshot>('eventa:invoke:electron:card-window:view-changed')
