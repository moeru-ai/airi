import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { env } from 'node:process'

import { activeBundle } from '@ergosphere-it/electron/main'
import { defineInvokeHandler } from '@moeru/eventa'
import { createContext } from '@moeru/eventa/adapters/electron/main'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { isLinux, isMacOS, isWindows } from 'std-env'

import {
  electron,
  electronAppGetLegacyArtistryConfig,
  electronAppGetVersion,
  electronAppIsWayland,
  electronAppOpenUserDataFolder,
  electronAppQuit,
  electronAppReloadWindows,
} from '../../../shared/eventa'
import { resolveIsWayland } from '../../app/ozone'

export function createAppService(params: { context: ReturnType<typeof createContext>['context'], window: BrowserWindow }) {
  defineInvokeHandler(params.context, electron.app.isMacOS, () => isMacOS)
  defineInvokeHandler(params.context, electron.app.isWindows, () => isWindows)
  defineInvokeHandler(params.context, electron.app.isLinux, () => isLinux)
  defineInvokeHandler(params.context, electronAppIsWayland, () => resolveIsWayland({
    explicitOzonePlatform: app.commandLine.getSwitchValue('ozone-platform'),
    ozonePlatformHint: app.commandLine.getSwitchValue('ozone-platform-hint'),
    env,
  }))
  defineInvokeHandler(params.context, electronAppOpenUserDataFolder, async () => {
    const path = app.getPath('userData')
    const openResult = await shell.openPath(path)
    if (openResult) {
      throw new Error(openResult)
    }
    return { path }
  })
  defineInvokeHandler(params.context, electronAppQuit, () => app.quit())
  defineInvokeHandler(params.context, electronAppReloadWindows, () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed())
        win.webContents.reload()
    }
  })
  defineInvokeHandler(params.context, electronAppGetLegacyArtistryConfig, async () => {
    try {
      const raw = await readFile(join(app.getPath('userData'), 'artistry', 'options.json'), 'utf-8')
      const parsed = JSON.parse(raw) as { artistryProvider?: unknown, artistryGlobals?: unknown }
      return {
        artistryProvider: typeof parsed?.artistryProvider === 'string' ? parsed.artistryProvider : undefined,
        artistryGlobals: parsed?.artistryGlobals && typeof parsed.artistryGlobals === 'object'
          ? parsed.artistryGlobals as Record<string, unknown>
          : undefined,
      }
    }
    catch {
      return null
    }
  })
}

/**
 * Serves the app version to the renderer of one window: the version of the bundle that runs. An update of the bundle
 * changes it without a new installer, so `app.getVersion()` can be older.
 *
 * The context hears only IPC from this window (`onlySameWindow`). A shared window context hears the IPC of all
 * windows, so one request runs the handler once for each open window. The adapter disposes the context, and with it
 * the handler, when the window closes.
 */
export function createAppVersionService(params: { window: BrowserWindow }) {
  const { context } = createContext(ipcMain, params.window, { onlySameWindow: true })
  defineInvokeHandler(context, electronAppGetVersion, () => activeBundle.version)
}
