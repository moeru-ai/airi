import type { CardHome } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import type { Size, WebContents } from 'electron'

import type { CardViewSnapshot, CardWindowFit, CardWindowsState } from '../../../shared/eventa'
import type { I18n } from '../../libs/i18n'
import type { ServerChannel } from '../../services/airi/channel-server'

import { useLogg } from '@guiiai/logg'
import { defineInvoke, defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { isRendererUnavailable, onWindowClosed } from '@proj-airi/electron-vueuse/main'
import { BrowserWindow, ipcMain, screen } from 'electron'
import { isMacOS } from 'std-env'

import icon from '../../../../resources/icon.png?asset'

import { CARD_WINDOW_FRAME } from '../../../shared/card-window-frame'
import {
  electronCardWindowDraw,
  electronCardWindowFit,
  electronCardWindowMounted,
  electronCardWindowsChanged,
  electronCardWindowsClose,
  electronCardWindowsConnect,
  electronCardWindowShown,
  electronCardWindowsKeepView,
  electronCardWindowsOpen,
  electronCardWindowsPrepare,
  electronCardWindowViewChanged,
} from '../../../shared/eventa'
import { clampBoundsWithinRect } from '../../../shared/utils/electron/display'
import { showWindow } from '../../libs/electron/focus'
import { baseUrl, getPreloadPath, getRendererRoot, load, withHashRoute } from '../../libs/electron/location'
import { createWindowContext, requireMainFrameSender } from '../../libs/electron/window-context'
import { wholePixels } from '../chat/floating-placement'
import { showWindowOnAllWorkspaces } from '../shared/app-icon'
import { protectPrivilegedWindowNavigation, setupBaseWindowElectronInvokes, transparentWindowConfig } from '../shared/window'

/** A window whose page can draw a card. */
interface CardWindow {
  window: BrowserWindow
  /** The width of the card in the chat, the scale that the hand gave it, and its view. A window that waits has no card. */
  card?: { width: number, scale: number, view: CardViewSnapshot }
  draw: (card: { home: CardHome, width: number, view: CardViewSnapshot }) => Promise<boolean>
  /** Unfolds or folds the card. After the fold, the page closes the window. */
  setShown: (shown: boolean) => void
  /** The window of the chat that the card belongs to. */
  chat?: BrowserWindow
}

interface OpenRequest {
  key: string
  home: CardHome
  size: Size
  view: CardViewSnapshot
}

/**
 * Opens a window for a card of a reply, and tells the chats which cards have one.
 *
 * One window stays loaded while hidden, as the window of the app menu does. The next card opens in it without the load
 * of a page. After its card unfolded, the page asks for another window, because a load drops frames of the unfold.
 * A window closes for good with its card.
 */
export function setupCardWindows(params: { serverChannel: ServerChannel, i18n: I18n }): void {
  const log = useLogg('main/card-windows').useGlobalConfig()
  /** The windows that show, by the key of their card. */
  const windows = new Map<string, CardWindow>()
  /** The cards whose window is on its way. A chat that draws the card again offers the button before the window shows. */
  const opening = new Map<string, Promise<void>>()
  /** Sends the list to the windows with a chat, by the id of their contents. */
  const chats = new Map<number, (cards: CardWindowsState) => void>()
  /**
   * The views of the cards that came back. A chat reports its changes, so a chat that opens later draws a card as the
   * owner left it. A view stays until the app quits, and never reaches the disk.
   */
  const views = new Map<string, CardViewSnapshot>()
  /** The loaded window that waits for the next card. */
  let spare: Promise<CardWindow> | undefined

  /** A page can close its chat while its window stays, for example after fullscreen. The page then ignores the state. */
  function publish(returned: CardWindowsState['views']) {
    const cards = { out: [...windows.keys()], views: returned }
    chats.forEach(send => send(cards))
  }

  /** The chat draws the card again, from the last view that its window reported. */
  function giveBack(key: string, { card }: CardWindow) {
    windows.delete(key)
    views.set(key, card!.view)
    publish({ [key]: card!.view })
  }

  function connect(contents: WebContents) {
    const window = BrowserWindow.fromWebContents(contents)
    if (window && !chats.has(contents.id)) {
      const { context } = createWindowContext(window)
      chats.set(contents.id, (cards) => {
        if (!isRendererUnavailable(window))
          context.emit(electronCardWindowsChanged, cards)
      })
      contents.once('destroyed', () => chats.delete(contents.id))
    }
    // The other chats can hold a newer view than this one, on its way here.
    chats.get(contents.id)?.({ out: [...windows.keys()], views: Object.fromEntries(views) })
  }

  async function createCardWindow(): Promise<CardWindow> {
    const window = new BrowserWindow({
      title: 'Card',
      show: false,
      icon,
      // The page owns the resizing, as in the floating chat. A transparent window flickers when the system resizes it.
      resizable: false,
      ...transparentWindowConfig(),
      webPreferences: {
        preload: getPreloadPath(),
        sandbox: true,
      },
    })
    showWindowOnAllWorkspaces(window)
    if (isMacOS) {
      window.setFullScreenable(false)
      window.setWindowButtonVisibility(false)
    }
    protectPrivilegedWindowNavigation(window)

    const { context } = createWindowContext(window)
    const mounted = Promise.withResolvers<void>()
    // A window can close before anything waits for its page, and then nothing handles the rejection.
    mounted.promise.catch(() => {})
    onWindowClosed(window, () => mounted.reject(new Error('The card window closed before its page mounted')))
    window.webContents.on('render-process-gone', () => {
      if (!window.isDestroyed())
        window.close()
    })
    let isMounted = false
    defineInvokeHandler(context, electronCardWindowMounted, () => {
      // A page that loads again lost its card, and its window then shows nothing.
      if (isMounted)
        return window.close()
      isMounted = true
      mounted.resolve()
    })
    const cardWindow: CardWindow = {
      window,
      draw: defineInvoke(context, electronCardWindowDraw),
      setShown: shown => context.emit(electronCardWindowShown, { shown, side: chatSideOf(cardWindow) }),
    }
    defineInvokeHandler(context, electronCardWindowFit, change => fit(cardWindow, change))
    defineInvokeHandler(context, electronCardWindowViewChanged, (view) => {
      if (cardWindow.card)
        cardWindow.card.view = view
    })

    try {
      await setupBaseWindowElectronInvokes({ context, window, serverChannel: params.serverChannel, i18n: params.i18n })
      await load(window, withHashRoute(baseUrl(getRendererRoot()), '/card-window', {
        query: { 'stage-runtime': 'minimal', 'synced-leader': 'false' },
      }))
      await mounted.promise
    }
    catch (error) {
      if (!window.isDestroyed())
        window.destroy()
      throw error
    }
    return cardWindow
  }

  /** The windows can move between the unfold and the fold, so each of them reads the side again. */
  function chatSideOf({ window, chat }: CardWindow): 'left' | 'right' {
    if (!chat || chat.isDestroyed())
      return 'right'
    const [card, other] = [window, chat].map(window => window.getBounds())
    return other.x + other.width / 2 < card.x + card.width / 2 ? 'left' : 'right'
  }

  /**
   * Makes a window as large as its card and the frame around it. The card decides its width and its height, and the hand
   * decides one scale for both, so the window ends where the card ends.
   */
  function fit({ window, card }: CardWindow, { height, pull }: CardWindowFit) {
    if (!card)
      return
    // The page counts in CSS pixels, and its zoom factor turns them into pixels of the screen.
    const zoom = window.webContents.getZoomFactor()
    const full = { width: card.width * zoom, height: height * zoom }
    const frame = { width: 2 * CARD_WINDOW_FRAME.side * zoom, height: (CARD_WINDOW_FRAME.top + CARD_WINDOW_FRAME.side) * zoom }
    const from = pull?.from ?? window.getBounds()
    const { workArea } = screen.getDisplayMatching(from)
    // The bar keeps room for its button and for a hand that moves the window, also over a card that is far too high.
    const smallest = 2 * CARD_WINDOW_FRAME.button / card.width
    const largest = Math.max(Math.min((workArea.width - frame.width) / full.width, (workArea.height - frame.height) / full.height), smallest)

    const pulls = (edge: 'n' | 's' | 'e' | 'w') => pull?.direction.includes(edge) ?? false
    if (pull) {
      // The pulled edge or corner moves along one line while the card scales. It takes the point nearest to the hand.
      const line = {
        x: (Number(pulls('e')) - Number(pulls('w'))) * full.width,
        y: (Number(pulls('s')) - Number(pulls('n'))) * full.height,
      }
      const scale = (from.width - frame.width) / full.width + (pull.deltaX * line.x + pull.deltaY * line.y) / (line.x ** 2 + line.y ** 2)
      card.scale = Math.min(Math.max(scale, smallest), largest)
    }

    // A card that gets too high for the screen shrinks, and takes the scale of the hand again when it has room.
    const width = wholePixels(Math.min(card.scale, largest) * full.width + frame.width)
    // The page scales the card to this width in whole pixels, so the height comes from it.
    const size = { width, height: wholePixels((width - frame.width) / full.width * full.height + frame.height) }
    // The side across from the hand stays. Without a hand, the window grows down.
    const x = pulls('w') ? from.x + from.width - size.width : from.x
    const y = pulls('n') ? from.y + from.height - size.height : from.y
    // A window that reaches the end of the work area grows to the other side. A side that the owner moved out stays out.
    const left = Math.min(workArea.x, from.x)
    const top = Math.min(workArea.y, from.y)
    const room = {
      x: left,
      y: top,
      width: Math.max(workArea.x + workArea.width, from.x + from.width) - left,
      height: Math.max(workArea.y + workArea.height, from.y + from.height) - top,
    }
    window.setBounds(clampBoundsWithinRect({ x, y, ...size }, room))
  }

  function prepare(): Promise<CardWindow> {
    if (!spare) {
      const next = spare = createCardWindow()
      const forget = () => {
        if (spare === next)
          spare = undefined
      }
      next.then(({ window }) => onWindowClosed(window, forget), (error) => {
        log.withError(error).warn('A card window did not load')
        forget()
      })
    }
    return spare
  }

  function open(request: OpenRequest, chat: WebContents) {
    const running = opening.get(request.key) ?? openWindow(request, chat).finally(() => opening.delete(request.key))
    opening.set(request.key, running)
    return running
  }

  async function openWindow({ key, home, size, view }: OpenRequest, chat: WebContents) {
    // Another card that opens meanwhile gets a window of its own.
    const next = prepare()
    spare = undefined
    const cardWindow = await next
    const { window, draw, setShown } = cardWindow
    cardWindow.chat = BrowserWindow.fromWebContents(chat) ?? undefined
    cardWindow.card = { width: size.width, scale: 1, view }
    try {
      fit(cardWindow, { height: size.height })
      window.center()
      if (!await draw({ home, width: size.width, view }))
        throw new Error('No card draws the part')

      onWindowClosed(window, () => {
        if (windows.get(key) === cardWindow)
          giveBack(key, cardWindow)
      })
      windows.set(key, cardWindow)
      setShown(true)
      showWindow(window)
      publish({})
    }
    catch (error) {
      if (!window.isDestroyed())
        window.close()
      void prepare().catch(() => {})
      throw error
    }
  }

  function close(key: string) {
    const cardWindow = windows.get(key)
    if (!cardWindow)
      return
    // The chat draws the card again while the window folds.
    giveBack(key, cardWindow)
    cardWindow.setShown(false)
  }

  const { context } = createContext(ipcMain)
  defineInvokeHandler(context, electronCardWindowsConnect, (_, options) => connect(requireMainFrameSender(options)))
  defineInvokeHandler(context, electronCardWindowsPrepare, async () => {
    await prepare()
  })
  defineInvokeHandler(context, electronCardWindowsOpen, (payload, options) => open(payload, requireMainFrameSender(options)))
  defineInvokeHandler(context, electronCardWindowsClose, payload => close(payload.key))
  defineInvokeHandler(context, electronCardWindowsKeepView, ({ key, view }) => {
    views.set(key, view)
  })
}
