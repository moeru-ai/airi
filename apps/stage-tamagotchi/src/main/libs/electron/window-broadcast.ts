import type { Eventa } from '@moeru/eventa'
import type { BrowserWindow } from 'electron'

import { createContext } from '@moeru/eventa/adapters/electron/main'
import { ipcMain } from 'electron'

/**
 * Emits one Eventa event to each of a set of windows, for an event that has no call sender, such as a progress update.
 *
 * NOTICE:
 * An unbound Eventa main context sends only to the sender of an incoming call, so each window needs a bound context.
 * Source: @moeru/eventa/adapters/electron/main createContext.
 * Remove when Eventa supports broadcasts from an unbound main context.
 */
export function createWindowBroadcast(onError: (error: unknown) => void) {
  const contexts = new WeakMap<BrowserWindow, ReturnType<typeof createContext>>()
  return function broadcast<T>(windows: Iterable<BrowserWindow>, event: Eventa<T>, body: T) {
    for (const window of windows) {
      if (window.isDestroyed())
        continue
      let target = contexts.get(window)
      if (!target) {
        target = createContext(ipcMain, window, { onlySameWindow: true })
        contexts.set(window, target)
      }
      void target.context.emit(event, body).catch(onError)
    }
  }
}
