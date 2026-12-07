import type { I18n } from '../../libs/i18n'
import type { ServerChannel } from '../../services/airi/channel-server'

import { BrowserWindow, ipcMain } from 'electron'
import { isMacOS } from 'std-env'

import icon from '../../../../resources/icon.png?asset'

import { electronAnnouncementsSelect } from '../../../shared/eventa'
import { focusWindow, showWindow } from '../../libs/electron/focus'
import { baseUrl, getPreloadPath, getRendererRoot, load, withHashRoute } from '../../libs/electron/location'
import { createWindowContext } from '../../libs/electron/window-context'
import { createReusableWindow } from '../../libs/electron/window-manager'
import { customTitleBarWindowConfig, protectPrivilegedWindowNavigation } from '../shared'
import { setupBaseWindowElectronInvokes } from '../shared/window'

/**
 * The window of the Cloud announcements.
 *
 * Desktop shows announcements only when the user opens them from the app menu, so the window never opens by itself.
 * It reuses one window, and a second open brings it to the front.
 */
export function setupAnnouncementsWindowReusable(params: {
  i18n: I18n
  serverChannel: ServerChannel
}) {
  /** The announcement to select when the window loads. A window that is already open gets an event instead. */
  let pendingSelection: string | undefined
  let windowContext: ReturnType<typeof createWindowContext>['context'] | undefined

  const reusable = createReusableWindow(async () => {
    const window = new BrowserWindow({
      title: 'Announcements',
      width: 860,
      height: 600,
      minWidth: 480,
      minHeight: 400,
      show: false,
      maximizable: false,
      minimizable: false,
      icon,
      // As the chat window: on macOS the window is transparent, so the page can show the window glass behind its frame.
      ...(isMacOS ? { transparent: true, backgroundColor: '#00000000' } : {}),
      ...customTitleBarWindowConfig(),
      webPreferences: {
        preload: getPreloadPath(),
        sandbox: false,
      },
    })

    if (isMacOS)
      window.setWindowButtonVisibility(true)
    window.on('ready-to-show', () => showWindow(window))
    protectPrivilegedWindowNavigation(window)

    // TODO: remove once eventa supports window-namespaced contexts, as in the other windows.
    ipcMain.setMaxListeners(0)
    const { context } = createWindowContext(window)
    windowContext = context
    window.on('closed', () => {
      if (windowContext === context)
        windowContext = undefined
    })
    await setupBaseWindowElectronInvokes({ context, window, i18n: params.i18n, serverChannel: params.serverChannel })

    const selection = pendingSelection
    pendingSelection = undefined
    await load(window, withHashRoute(baseUrl(getRendererRoot()), '/announcements', {
      query: { 'stage-runtime': 'minimal', 'synced-leader': 'false', ...(selection ? { announcement: selection } : {}) },
    }))

    return window
  })

  /**
   * Shows the window in front, and creates it first when it is closed. `announcementId` selects one announcement.
   *
   * A window that starts loading now reads the selection from its URL. A window that is open, or that another call
   * is still creating, gets it by event once `getWindow` resolves, after its page loaded.
   */
  return async function openAnnouncementsWindow(announcementId?: string) {
    if (announcementId)
      pendingSelection = announcementId
    const window = await reusable.getWindow()
    if (announcementId && pendingSelection === announcementId) {
      pendingSelection = undefined
      windowContext?.emit(electronAnnouncementsSelect, { announcementId })
    }
    focusWindow(window)
  }
}

export type OpenAnnouncementsWindow = ReturnType<typeof setupAnnouncementsWindowReusable>
