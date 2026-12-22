import type { createContext } from '@moeru/eventa/adapters/electron/main'
import type { ResizeDirection } from '@proj-airi/electron-eventa'
import type { Point, Rectangle } from 'electron'

import type { ChatFloatingPlacement, ChatFloatingState, ChatMagnetState } from '../../../shared/eventa'
import type { ChatContact } from '../../../shared/utils/electron/chat-magnet'

import { defineInvokeHandler } from '@moeru/eventa'
import { initScreenCaptureForWindow } from '@proj-airi/electron-screen-capture/main'
import { isRendererUnavailable, onWindowClosed } from '@proj-airi/electron-vueuse/main'
import { animate } from 'animejs'
import { BrowserWindow, screen } from 'electron'
import { clamp, debounce } from 'es-toolkit'
import { isMacOS } from 'std-env'

import icon from '../../../../resources/icon.png?asset'

import {
  electronChatFloatingContentHidden,
  electronChatFloatingFold,
  electronChatFloatingGetState,
  electronChatFloatingMoveEnd,
  electronChatFloatingMoveTo,
  electronChatFloatingResizeBy,
  electronChatFloatingStateChanged,
  electronChatMagnetChanged,
} from '../../../shared/eventa'
import { chatColumnOf, chatMagnet, chatPanelOf, chatReleaseGlide, chatSideOf, nearestChatContact, pullOnChat } from '../../../shared/utils/electron/chat-magnet'
import { clampBoundsWithinRect } from '../../../shared/utils/electron/display'
import { focusWindow } from '../../libs/electron/focus'
import { baseUrl, getPreloadPath, getRendererRoot, load, withHashRoute } from '../../libs/electron/location'
import { createWindowContext } from '../../libs/electron/window-context'
import { createReusableWindow } from '../../libs/electron/window-manager'
import { showWindowOnAllWorkspaces } from '../shared/app-icon'
import { protectPrivilegedWindowNavigation, resizeBoundsByDelta, transparentWindowConfig } from '../shared/window'
import { defaultAttachedOffset, followingOffset, keepChatOnDisplay, wholePixels } from './floating-placement'

type EventaContext = ReturnType<typeof createContext>['context']

/**
 * Smallest floating chat that still shows the composer above one short bubble, with the 56px column of the window
 * buttons and the characters beside the panel. A smaller size that the config saved grows to it.
 */
const minimumSize = { width: 440, height: 360 }

/** Floating chat bounds that the chat window config persists. */
interface FloatingChatBounds {
  width: number
  height: number
  /** Position in `free` placement. */
  x?: number
  y?: number
  /** Position in `attached` placement, from the top left corner of the main window. */
  attachedOffset?: Point
}

/** A move of the chat by its grip. */
interface ChatMove {
  /** Where the hand puts the chat, before the magnet moves it. */
  hand: Point
  /**
   * From the pointer to `hand`. A screen edge stops a free chat while the pointer goes on, so a chat that attaches there
   * counts the pull from the place where it attached.
   */
  offset: Point
  /**
   * `false` after the hand pulled the chat off, until the chat has left the reach of the magnet. Without it, a chat that
   * a screen edge keeps near would attach again at once.
   */
  attaches: boolean
  /** The place of the last step of an attached chat, which tells a slide from a jump to another edge. */
  last?: { contact: ChatContact, hand: Point }
}

/** The transparent chat window of the `floating` chat mode. */
interface FloatingChatWindow {
  /** Shows the chat unfolded and focused, creating the window when needed. */
  open: () => Promise<void>
  /** Folds a shown chat, or opens a folded or hidden one. The chat button calls this. */
  toggle: () => Promise<void>
  /** Closes the window, including one that is still being created. */
  close: () => void
  /** Returns the window without creating one. */
  getOpenWindow: () => BrowserWindow | undefined
  /**
   * Applies the persisted pin and message feed without moving the window. An attached chat keeps the pin of the main
   * window and the layout that it has.
   */
  applyPreferences: () => void
  /** Whether the chat is unfolded, which the chat button shows as pressed. */
  isUnfolded: () => boolean
  /** Hides the chat while the main window covers its display, and shows it again after, unless it is folded. */
  setCovered: (covered: boolean) => void
}

/** A place this far from the last one is at another edge of the main window, in pixels. */
const jumpDistance = 24

/** A work area without edges, for a place that no edge of the screen limits. */
const everywhere: Rectangle = { x: -1e6, y: -1e6, width: 2e6, height: 2e6 }

/** Every edge and corner of a chat that shares none with the main window. */
const allResizeEdges: ResizeDirection[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

/** The edges and corners of an attached chat that do not touch the main window. */
function attachedResizeEdges({ normal }: ChatContact): ResizeDirection[] {
  const shared = Math.abs(normal.x) > Math.abs(normal.y)
    ? normal.x < 0 ? 'e' : 'w'
    : normal.y < 0 ? 's' : 'n'
  return allResizeEdges.filter(edge => !edge.includes(shared))
}

/**
 * Owns the floating chat window: its placement beside the main window, the
 * fold that the chat button drives, and the resize from its edges.
 *
 * State model:
 * - `folded` is the chat button state. It starts `true` because no chat is
 *   shown yet. The renderer animates a fold first; the window hides when the
 *   renderer reports {@link electronChatFloatingContentHidden}.
 * - `attachedOffset` is where the user attached the chat, from the main window. It changes only when the user moves or
 *   resizes the chat. `offset` is where an attached chat is now. It leaves `attachedOffset` when the work area has no
 *   room there, and comes back once there is room again.
 * - `move` is the drag by the grip. During it, the magnet attaches the chat, resists the hand, and tears off.
 * - `glide` closes the distance to a new place over a short animation. The chat is always at its place plus `glide`, so
 *   a drag or a move of the main window continues during the glide.
 * - The window itself is created on the first open and destroyed on a switch
 *   to the legacy mode. Its eventa context disposes with it.
 */
export function setupFloatingChatWindow(params: {
  getMainWindow: () => BrowserWindow | undefined
  getPlacement: () => ChatFloatingPlacement
  /** Whether the chat shows as a message feed. */
  getDanmaku: () => boolean
  /** Whether a `free` chat stays above other windows. */
  getPinned: () => boolean
  getBounds: () => FloatingChatBounds
  saveBounds: (bounds: FloatingChatBounds) => void
  /** Saves whether the chat is attached. Only the magnet changes it. */
  savePlacement: (placement: ChatFloatingPlacement) => void
  /** Registers the services that every chat renderer uses, shared with the legacy window. */
  setupChatInvokes: (window: BrowserWindow, context: EventaContext) => Promise<void>
  /** Called when the chat folds or unfolds. */
  onFoldedChange: () => void
  /** Reports the magnet to the main window, which draws its part of it. `undefined` ends it. */
  onMagnetChange: (state: ChatMagnetState | undefined) => void
}): FloatingChatWindow {
  let context: EventaContext | undefined
  let folded = true
  let side: 'left' | 'right' = 'left'
  let resizeEdges: readonly ResizeDirection[] = allResizeEdges
  let attachedOffset: Point | undefined
  let offset: Point | undefined
  /** Where a `free` chat is meant to be. */
  let freePosition: Point = { x: 0, y: 0 }
  let move: ChatMove | undefined
  const glide = { x: 0, y: 0 }
  let glideAnimation: ReturnType<typeof animate> | undefined
  /** `true` while a chat attaches because the main window came near. The magnet shows then, without a drag. */
  let attaching = false
  let magnetShown = false
  /** The chat window's own always-on-top state, as its `always-on-top-changed` events report it. */
  let pinned = false
  /** `true` while the main window covers its display. The chat hides then, and shows again after unless folded. */
  let covered = false
  let detachFromMain: (() => void) | undefined
  /**
   * The size the chat is meant to have. A new window takes the saved size, and
   * then only a resize from its edges changes it.
   */
  let size = { width: minimumSize.width, height: minimumSize.height }

  /** The chat's position with the size it is meant to have. */
  function boundsOf(target: BrowserWindow): Rectangle {
    const { x, y } = target.getBounds()
    return { x, y, ...size }
  }

  /** Puts the chat at `x`, `y` in the size it is meant to have. */
  function placeAt(target: BrowserWindow, x: number, y: number) {
    // NOTICE:
    // Above 100% scaling on Windows, a non-resizable window changes size a
    // little on each move. Moves that reuse `getBounds()` or `setPosition` add
    // these up, so a drag made the chat wide. Moves set `size` instead.
    // Source: https://github.com/electron/electron/issues/13043
    // Removal: Electron keeps the size of a moved non-resizable window.
    const current = target.getBounds()
    if (current.x !== x || current.y !== y || current.width !== size.width || current.height !== size.height)
      target.setBounds({ x, y, ...size })
  }

  /** The main window that the chat can attach to. A main window that covers its display has no place for it. */
  function attachableMain() {
    const main = params.getMainWindow()
    return main && !main.isDestroyed() && !covered ? main : undefined
  }

  /** The place where a chat at `position` touches the main window, and the work area that limits it. */
  function contactAt(main: BrowserWindow, position: Point) {
    const mainBounds = main.getBounds()
    const { workArea } = screen.getDisplayMatching(mainBounds)
    return { mainBounds, workArea, contact: nearestChatContact({ ...position, ...size }, mainBounds, workArea) }
  }

  function currentState(): ChatFloatingState {
    const placement = params.getPlacement()
    return {
      placement,
      danmaku: params.getDanmaku(),
      side,
      resizeEdges: [...resizeEdges],
      folded,
      pinned,
    }
  }

  function emitState() {
    context?.emit(electronChatFloatingStateChanged, currentState())
  }

  function setFolded(value: boolean) {
    if (folded === value)
      return
    folded = value
    params.onFoldedChange()
  }

  /** Where an attached chat stays once the main window rests. It is always inside the work area. */
  function restingOffset(mainBounds: Rectangle): Point {
    attachedOffset ??= defaultAttachedOffset(mainBounds, size)
    const { workArea } = screen.getDisplayMatching(mainBounds)
    const following = followingOffset(mainBounds, size, workArea, attachedOffset, offset ?? attachedOffset)
    if (following)
      return following
    const position = { x: mainBounds.x + attachedOffset.x, y: mainBounds.y + attachedOffset.y, ...size }
    const inside = nearestChatContact(position, mainBounds, workArea) ?? clampBoundsWithinRect(position, workArea)
    return { x: inside.x - mainBounds.x, y: inside.y - mainBounds.y }
  }

  /**
   * Where the chat is meant to be now, without the glide. It also updates what depends on the place: the side of the
   * column and the edges that resize the chat.
   */
  function place(): Point & { tension: number, pressure: number } {
    const main = attachableMain()
    if (params.getPlacement() !== 'attached' || !main) {
      settleSide(allResizeEdges)
      return { ...freePosition, tension: 0, pressure: 0 }
    }

    const mainBounds = main.getBounds()
    if (!move) {
      offset ??= restingOffset(mainBounds)
      const position = { x: mainBounds.x + offset.x, y: mainBounds.y + offset.y }
      // The edges and the side follow from the place. The work area has no part in it.
      const contact = nearestChatContact({ ...position, ...size }, mainBounds, everywhere)
      settleSide(contact ? attachedResizeEdges(contact) : allResizeEdges, { chat: position, main: mainBounds })
      return { ...position, tension: 0, pressure: 0 }
    }

    const wanted = move.hand
    const { workArea, contact } = contactAt(main, wanted)
    // A work area without room for the chat beside the main window keeps the chat inside.
    if (!contact)
      return { ...clampBoundsWithinRect({ ...wanted, ...size }, workArea), tension: 0, pressure: 0 }

    offset = { x: contact.x - mainBounds.x, y: contact.y - mainBounds.y }
    const { tension, pressure, shift } = pullOnChat(contact)
    const position = { x: contact.x + contact.normal.x * shift, y: contact.y + contact.normal.y * shift }
    settleSide(attachedResizeEdges(contact), { chat: position, main: mainBounds })
    return { ...position, tension, pressure }
  }

  function settleSide(edges: readonly ResizeDirection[], attached?: { chat: Point, main: Rectangle }) {
    // A chat that leaves the main window keeps the side of its column.
    const nextSide = attached ? chatSideOf({ ...attached.chat, ...size }, attached.main, side) : side
    const changed = nextSide !== side || edges.join() !== resizeEdges.join()
    side = nextSide
    resizeEdges = edges
    if (changed)
      emitState()
  }

  /** Moves the window to its place plus the glide, and reports the magnet. */
  function settle(target: BrowserWindow) {
    if (target.isDestroyed() || covered)
      return
    const { x, y, ...pull } = place()
    const bounds = { x: wholePixels(x + glide.x), y: wholePixels(y + glide.y), ...size }
    placeAt(target, bounds.x, bounds.y)
    emitMagnet(bounds, pull)
  }

  function emitMagnet(bounds: Rectangle, pull: { tension: number, pressure: number }) {
    const main = attachableMain()
    if (!main || (!move && !attaching)) {
      clearMagnet()
      return
    }

    magnetShown = true
    const attached = params.getPlacement() === 'attached'
    const { mainBounds, contact } = contactAt(main, bounds)
    const chat = { ...bounds, x: bounds.x - mainBounds.x, y: bounds.y - mainBounds.y }
    // The message feed fills the whole window, and it has no column.
    const feed = params.getDanmaku()
    const state: ChatMagnetState = {
      attached,
      closeness: attached ? 1 : clamp((chatMagnet.sight - (contact?.distance ?? Infinity)) / (chatMagnet.sight - chatMagnet.reach), 0, 1),
      ...pull,
      main: { width: mainBounds.width, height: mainBounds.height },
      chat,
      panel: feed ? chat : chatPanelOf(chat, side),
      column: feed ? undefined : chatColumnOf(chat, side),
    }
    context?.emit(electronChatMagnetChanged, state)
    params.onMagnetChange(state)
  }

  /** Tells both windows that the magnet shows no longer. */
  function clearMagnet() {
    if (!magnetShown)
      return
    magnetShown = false
    context?.emit(electronChatMagnetChanged, undefined)
    params.onMagnetChange(undefined)
  }

  function stopGlide() {
    glideAnimation?.pause()
    glideAnimation = undefined
    glide.x = 0
    glide.y = 0
    attaching = false
  }

  /**
   * Moves the chat from `from` to its place over a short animation. The default ease starts at full speed, so the chat
   * answers the hand at once.
   */
  function glideFrom(target: BrowserWindow, from: Point, duration: number, ease: 'outCubic' | 'inOutQuad' = 'outCubic') {
    stopGlide()
    const to = place()
    glide.x = from.x - to.x
    glide.y = from.y - to.y
    glideAnimation = animate(glide, {
      x: 0,
      y: 0,
      duration,
      ease,
      onRender: () => settle(target),
      onComplete: () => {
        glideAnimation = undefined
        attaching = false
        settle(target)
      },
    })
  }

  /** Attaches the chat where it touches the main window, or takes it off. */
  function changePlacement(target: BrowserWindow, placement: ChatFloatingPlacement) {
    params.savePlacement(placement)
    linkPlacement(target)
  }

  /** Attaches a `free` chat that the main window came near to. */
  function attachNearMain(target: BrowserWindow) {
    const main = attachableMain()
    if (!main || move || folded || params.getPlacement() === 'attached' || target.isDestroyed() || !target.isVisible() || !main.isVisible())
      return
    const bounds = boundsOf(target)
    const { mainBounds, contact } = contactAt(main, bounds)
    if (!contact || contact.distance > chatMagnet.reach)
      return
    attachedOffset = { x: contact.x - mainBounds.x, y: contact.y - mainBounds.y }
    offset = attachedOffset
    // Both windows hear of the free chat first, so they show how it attaches.
    attaching = true
    emitMagnet(bounds, { tension: 0, pressure: 0 })
    changePlacement(target, 'attached')
    glideFrom(target, bounds, 180)
    attaching = true
    persistBounds()
  }

  /** Puts `attachedOffset` back on the edge of the main window, after one of the two windows changed its size. */
  function attachAt(main: BrowserWindow, position: Point) {
    const mainBounds = main.getBounds()
    const contact = nearestChatContact({ ...position, ...size }, mainBounds, everywhere) ?? position
    attachedOffset = { x: contact.x - mainBounds.x, y: contact.y - mainBounds.y }
    offset = undefined
  }

  /** Takes an attached chat to the offset that `next` gives. A chat that changes its place moves there visibly. */
  function followMain(target: BrowserWindow, next: (mainBounds: Rectangle) => Point | undefined) {
    const main = attachableMain()
    if (!main || target.isDestroyed() || move)
      return

    const mainBounds = main.getBounds()
    const last = offset
    offset = next(mainBounds) ?? offset
    const changed = last !== undefined && offset !== undefined && (offset.x !== last.x || offset.y !== last.y)
    // The chat can cross the whole main window, so it starts slowly. It starts beside the main window: on macOS the bounds
    // of the chat itself are as old as the last report.
    if (changed && target.isVisible() && !folded)
      glideFrom(target, { x: mainBounds.x + last.x + glide.x, y: mainBounds.y + last.y + glide.y }, 280, 'inOutQuad')
    else if (changed || !glideAnimation)
      settle(target)
  }

  /**
   * Follows a main window that moves. Between two reports of the window server, the chat keeps its offset, also where it
   * leaves the work area. It comes back inside once there is a place for it, or once the main window rests.
   */
  function followMovingMain(target: BrowserWindow) {
    followMain(target, (mainBounds) => {
      attachedOffset ??= defaultAttachedOffset(mainBounds, size)
      return followingOffset(mainBounds, size, screen.getDisplayMatching(mainBounds).workArea, attachedOffset, offset ?? attachedOffset)
    })
  }

  /** Keeps the chat's pin equal to the main window's. Returns the function that stops it. */
  function followMainPin(main: BrowserWindow, target: BrowserWindow) {
    const follow = (_: Electron.Event, isAlwaysOnTop: boolean) => target.setAlwaysOnTop(isAlwaysOnTop)
    target.setAlwaysOnTop(main.isAlwaysOnTop())
    main.on('always-on-top-changed', follow)
    return () => main.off('always-on-top-changed', follow)
  }

  /**
   * Keeps an attached chat beside the main window.
   *
   * On macOS, while the chat does not have keyboard focus, it is a child
   * window of the main window, and the window server moves it with the main
   * window. The window server drags the main window by itself and reports few
   * `move` events during the drag, so a chat that only answered them would
   * trail far behind.
   *
   * On macOS, while the chat has keyboard focus, it leaves the main window. A
   * child takes its parent's window level, and the main window's level covers
   * the input method candidates of the text typed into the chat.
   *
   * The `move` and `resize` handlers run on every platform. They place a chat
   * that the window manager did not move with the main window, and they
   * change the place when the current one has no more room.
   */
  function attachToMain(target: BrowserWindow) {
    const main = params.getMainWindow()
    // A covered chat stays apart from the main window. A child window shows again with its parent, and an attached
    // chat follows the main window over the display.
    if (!main || main.isDestroyed() || covered)
      return

    const rest = debounce(() => followMain(target, restingOffset), 150)
    const follow = () => {
      followMovingMain(target)
      rest()
    }
    const followSize = () => {
      if (target.isDestroyed() || covered || move)
        return
      const { x, y } = main.getBounds()
      if (attachedOffset)
        attachAt(main, { x: x + attachedOffset.x, y: y + attachedOffset.y })
      settle(target)
    }
    const hideWithMain = () => target.hide()
    const showWithMain = () => {
      if (!folded && !covered)
        target.showInactive()
    }
    const linkToMain = () => target.setParentWindow(main)
    // Leaving the parent does not restore the chat's own window level.
    const unlinkFromMain = () => {
      target.setParentWindow(null)
      target.setAlwaysOnTop(main.isAlwaysOnTop())
    }

    const stopFollowingPin = followMainPin(main, target)
    // NOTICE:
    // Only macOS moves a child window with its parent during a drag, so only
    // macOS links the chat. With this link, the attached chat on Windows
    // flickered and used much CPU; the unlinked free chat did not.
    // Removal condition: a Windows build that keeps the link stable.
    const linksToMain = isMacOS
    if (linksToMain) {
      if (!target.isFocused())
        linkToMain()
      target.on('focus', unlinkFromMain)
      target.on('blur', linkToMain)
    }
    main.on('move', follow)
    main.on('resize', followSize)
    // A minimized chat does not follow the main window, so it catches up when
    // it comes back.
    target.on('restore', rest)
    main.on('hide', hideWithMain)
    main.on('show', showWithMain)

    detachFromMain = () => {
      rest.cancel()
      main.off('move', follow)
      main.off('resize', followSize)
      main.off('hide', hideWithMain)
      main.off('show', showWithMain)
      stopFollowingPin()
      if (!target.isDestroyed())
        target.off('restore', rest)
      if (linksToMain && !target.isDestroyed()) {
        target.off('focus', unlinkFromMain)
        target.off('blur', linkToMain)
        unlinkFromMain()
      }
    }
  }

  /** Links the chat to the main window while it is attached, and takes the pin of its placement. */
  function linkPlacement(target: BrowserWindow) {
    detachFromMain?.()
    detachFromMain = undefined

    // The chat pins with Electron's default level, never the shared
    // `setWindowAlwaysOnTop`: that level also covers the input method
    // candidates, and the chat takes text. An attached chat takes the main
    // window's pin state.
    if (params.getPlacement() === 'attached')
      attachToMain(target)
    else
      target.setAlwaysOnTop(params.getPinned())

    emitState()
  }

  /** A step of a drag by the grip: the magnet attaches the chat, resists the hand, or tears off. */
  function moveTo(target: BrowserWindow, pointer: Point) {
    const placed = keepChatOnDisplay({ ...pointer, ...size }, screen.getAllDisplays())
    move ??= { hand: pointer, offset: { x: 0, y: 0 }, attaches: true }
    const hand = { x: pointer.x + move.offset.x, y: pointer.y + move.offset.y }
    move.hand = hand
    const main = attachableMain()

    if (params.getPlacement() === 'attached' && main) {
      const { mainBounds, contact } = contactAt(main, hand)
      const before = boundsOf(target)
      const pull = contact && pullOnChat(contact)
      if (!contact || pull?.torn) {
        // Both windows hear of the step that tears first, so they know if it pulled or pushed. One fast step can come
        // from rest.
        if (pull)
          emitMagnet(before, { tension: pull.tension, pressure: pull.pressure })
        move.attaches = false
        move.last = undefined
        move.offset = { x: 0, y: 0 }
        freePosition = { x: placed.x, y: placed.y }
        changePlacement(target, 'free')
        glideFrom(target, before, 110)
        // They hear at once that the chat came free. A hand that lets go in the same moment ends the move after it.
        settle(target)
        return
      }
      attachedOffset = { x: contact.x - mainBounds.x, y: contact.y - mainBounds.y }
      // A hand that crosses the middle of the main window goes to another edge. The chat moves there visibly.
      const { last } = move
      const jumped = last !== undefined
        && Math.hypot(contact.x - last.contact.x, contact.y - last.contact.y) > Math.hypot(hand.x - last.hand.x, hand.y - last.hand.y) + jumpDistance
      move.last = { contact, hand }
      if (jumped)
        glideFrom(target, before, 160)
      else
        settle(target)
      return
    }

    freePosition = { x: placed.x, y: placed.y }
    const near = main?.isVisible() ? contactAt(main, placed) : undefined
    if (near?.contact && near.contact.distance > chatMagnet.reach)
      move.attaches = true
    if (near?.contact && near.contact.distance <= chatMagnet.reach && move.attaches) {
      const before = boundsOf(target)
      move.offset = { x: placed.x - pointer.x, y: placed.y - pointer.y }
      move.hand = { x: placed.x, y: placed.y }
      attachedOffset = { x: near.contact.x - near.mainBounds.x, y: near.contact.y - near.mainBounds.y }
      changePlacement(target, 'attached')
      glideFrom(target, before, 110)
      return
    }
    settle(target)
  }

  /** The hand let go. An attached chat that it pulled goes back to its place. */
  function endMove(target: BrowserWindow) {
    if (!move)
      return
    const before = boundsOf(target)
    move = undefined
    offset = undefined
    if (glideAnimation || params.getPlacement() === 'attached')
      glideFrom(target, before, chatReleaseGlide)
    settle(target)
    persistBounds()
  }

  function persistBounds() {
    // A chat keeps the position of the placement that it does not have now. A free chat can still glide to its position.
    const position = params.getPlacement() === 'attached' ? { attachedOffset } : freePosition
    params.saveBounds({ ...size, ...position })
  }

  function resizeBy(target: BrowserWindow, delta: { deltaX: number, deltaY: number, direction: ResizeDirection }) {
    // An edge that the chat shares with the main window stays in place.
    if (!resizeEdges.includes(delta.direction))
      return

    stopGlide()
    const resized = resizeBoundsByDelta(boundsOf(target), {
      ...delta,
      minWidth: minimumSize.width,
      minHeight: minimumSize.height,
    })
    // The chat stops growing at the edges of the work area, so the edge under
    // the cursor stays in reach.
    const placed = keepChatOnDisplay(resized, screen.getAllDisplays())
    size = { width: placed.width, height: placed.height }
    const main = attachableMain()
    if (params.getPlacement() === 'attached' && main)
      attachAt(main, placed)
    freePosition = { x: placed.x, y: placed.y }
    settle(target)

    persistBounds()
  }

  async function createWindow() {
    const saved = params.getBounds()
    size = { width: Math.max(saved.width, minimumSize.width), height: Math.max(saved.height, minimumSize.height) }
    attachedOffset = saved.attachedOffset
    offset = undefined
    const target = new BrowserWindow({
      title: 'Chat',
      width: size.width,
      height: size.height,
      show: false,
      icon,
      // The edges in the renderer own resizing. Transparent windows do not
      // resize reliably from native edges.
      resizable: false,
      webPreferences: {
        preload: getPreloadPath(),
        sandbox: false,
      },
      ...transparentWindowConfig(),
    })

    // The saved position may be on a display that is gone or smaller now.
    if (params.getPlacement() !== 'attached' && saved.x != null && saved.y != null) {
      const kept = keepChatOnDisplay({ x: saved.x, y: saved.y, ...size }, screen.getAllDisplays())
      size = { width: kept.width, height: kept.height }
      target.setBounds(kept)
    }
    const { x, y } = target.getBounds()
    freePosition = { x, y }
    // The main window can have another size than when the place was saved.
    const main = params.getMainWindow()
    if (main && !main.isDestroyed() && attachedOffset) {
      const mainBounds = main.getBounds()
      attachAt(main, { x: mainBounds.x + attachedOffset.x, y: mainBounds.y + attachedOffset.y })
    }

    showWindowOnAllWorkspaces(target)
    if (isMacOS) {
      target.setFullScreenable(false)
      target.setWindowButtonVisibility(false)
    }
    // The renderer turns click-through off while the cursor is over a bubble
    // or a control. `forward` keeps mouse moves coming while it is on.
    target.setIgnoreMouseEvents(true, { forward: true })
    protectPrivilegedWindowNavigation(target)

    // `onlySameWindow` hears only this window and disposes with it.
    const { context: targetContext } = createWindowContext(target)
    context = targetContext
    initScreenCaptureForWindow(target)
    // Every platform reports `move`; `moved` is only on macOS and Windows.
    // Only a chat that is not attached owns its position. An attached one
    // follows the main window, and a resize saves its size.
    const persistMove = debounce(() => {
      if (!target.isDestroyed() && params.getPlacement() !== 'attached')
        persistBounds()
    }, 300)
    // The main window moves by itself, and the end of that move has no event on every platform. A free chat attaches
    // once the main window rests near it.
    const attachAfterMainMove = debounce(() => attachNearMain(target), 150)
    main?.on('move', attachAfterMainMove)
    target.on('move', () => {
      // The system can move a free chat too, for example when a display goes away.
      if (params.getPlacement() !== 'attached' && !move && !glideAnimation) {
        const { x, y } = target.getBounds()
        freePosition = { x, y }
      }
      persistMove()
    })
    target.on('always-on-top-changed', (_, isAlwaysOnTop) => {
      pinned = isAlwaysOnTop
      emitState()
    })
    // Registered before any await, so a window that fails during setup
    // still releases the main window listeners when it is destroyed.
    onWindowClosed(target, () => {
      persistMove.cancel()
      attachAfterMainMove.cancel()
      if (main && !main.isDestroyed())
        main.off('move', attachAfterMainMove)
      stopGlide()
      move = undefined
      attaching = false
      detachFromMain?.()
      detachFromMain = undefined
      if (context === targetContext) {
        context = undefined
        setFolded(true)
        pinned = false
      }
      // The main window stays, and it draws the magnet until it hears the end.
      clearMagnet()
    })

    defineInvokeHandler(targetContext, electronChatFloatingGetState, () => currentState())
    defineInvokeHandler(targetContext, electronChatFloatingContentHidden, () => {
      // An unfold that overtook the animation leaves the window shown.
      if (folded)
        target.hide()
    })
    defineInvokeHandler(targetContext, electronChatFloatingFold, () => fold(target))
    defineInvokeHandler(targetContext, electronChatFloatingResizeBy, (delta) => {
      if (delta)
        resizeBy(target, delta)
    })
    defineInvokeHandler(targetContext, electronChatFloatingMoveTo, (position) => {
      if (position)
        moveTo(target, position)
    })
    defineInvokeHandler(targetContext, electronChatFloatingMoveEnd, () => endMove(target))

    try {
      await params.setupChatInvokes(target, targetContext)
      linkPlacement(target)
      settle(target)
      await load(target, withHashRoute(baseUrl(getRendererRoot()), '/chat-floating', {
        query: {
          'stage-runtime': 'minimal',
          'synced-leader': 'false',
        },
      }))
    }
    catch (error) {
      target.destroy()
      throw error
    }

    return target
  }

  const reusable = createReusableWindow(createWindow)

  async function open() {
    const target = await reusable.getWindow()
    setFolded(false)
    emitState()
    // The chat shows once the main window stops covering the display.
    if (covered)
      return

    if (target.isMinimized())
      target.restore()
    if (focusWindow(target))
      target.moveTop()
  }

  function fold(target: BrowserWindow) {
    setFolded(true)
    endMove(target)
    // A renderer that cannot animate would never report the fold as settled.
    if (isRendererUnavailable(target)) {
      target.hide()
      return
    }

    emitState()
  }

  return {
    open,
    async toggle() {
      const window = reusable.getOpenWindow()
      // The chat button shows the fold state, so a press always flips it. A
      // minimized or covered chat folds on this press and opens on the next.
      if (window && !folded) {
        fold(window)
        return
      }

      await open()
    },
    close: reusable.close,
    getOpenWindow: reusable.getOpenWindow,
    applyPreferences() {
      const window = reusable.getOpenWindow()
      if (!window)
        return
      // The pin change reports itself through `always-on-top-changed`. The state below carries the message feed.
      if (params.getPlacement() !== 'attached')
        window.setAlwaysOnTop(params.getPinned())
      emitState()
    },
    isUnfolded: () => !folded,
    setCovered(value: boolean) {
      const window = reusable.getOpenWindow()
      if (window)
        endMove(window)
      covered = value
      if (!window)
        return
      offset = undefined
      // The placement leaves the main window while it covers the display, and comes back to it after.
      linkPlacement(window)
      settle(window)
      if (value)
        window.hide()
      else if (!folded)
        window.showInactive()
    },
  }
}
