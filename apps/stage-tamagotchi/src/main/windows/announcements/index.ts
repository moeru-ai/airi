import type { I18n } from '../../libs/i18n'
import type { ServerChannel } from '../../services/airi/channel-server'

import { BrowserWindow, ipcMain } from 'electron'

import icon from '../../../../resources/icon.png?asset'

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
  const { getWindow } = createReusableWindow(async () => {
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
      ...customTitleBarWindowConfig(),
      webPreferences: {
        preload: getPreloadPath(),
        sandbox: false,
      },
    })

    window.on('ready-to-show', () => showWindow(window))
    protectPrivilegedWindowNavigation(window)

    // TODO: remove once eventa supports window-namespaced contexts, as in the other windows.
    ipcMain.setMaxListeners(0)
    const { context } = createWindowContext(window)
    await setupBaseWindowElectronInvokes({ context, window, i18n: params.i18n, serverChannel: params.serverChannel })

    await load(window, withHashRoute(baseUrl(getRendererRoot()), '/announcements', {
      query: { 'stage-runtime': 'minimal', 'synced-leader': 'false' },
    }))

    return window
  })

  /** Shows the window in front, and creates it first when it is closed. */
  return async function openAnnouncementsWindow() {
    focusWindow(await getWindow())
  }
}

export type OpenAnnouncementsWindow = ReturnType<typeof setupAnnouncementsWindowReusable>
