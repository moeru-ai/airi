import type { WebContents } from 'electron'

import { BrowserWindow } from 'electron'

/**
 * The windows that show the chat of the Runtime, and the Runtime itself. Only they read and change the approvals of the
 * desktop tools.
 */
export class ChatSurfaces {
  constructor(private readonly sources: {
    getRuntime: () => WebContents | undefined
    isChatWindow: (window: BrowserWindow) => boolean
  }) {}

  /** The Runtime while its window is open. */
  runtime(): { webContents: WebContents, window: BrowserWindow } | undefined {
    const webContents = this.sources.getRuntime()
    const window = webContents && !webContents.isDestroyed() ? BrowserWindow.fromWebContents(webContents) : null
    return webContents && window && !window.isDestroyed() ? { webContents, window } : undefined
  }

  /** The open chat windows and the Runtime window. */
  windows(): BrowserWindow[] {
    const runtime = this.sources.getRuntime()
    return BrowserWindow.getAllWindows().filter(window => !window.isDestroyed() && (this.sources.isChatWindow(window) || window.webContents === runtime))
  }

  /** Whether a sender is a chat window or the Runtime. */
  admits(sender: WebContents): boolean {
    const window = BrowserWindow.fromWebContents(sender)
    return Boolean(window && !window.isDestroyed() && (this.sources.isChatWindow(window) || sender === this.sources.getRuntime()))
  }

  /** The Runtime that a chat window changes grants for. A sender that is no chat window gets none. */
  runtimeFor(sender: WebContents): WebContents | undefined {
    const window = BrowserWindow.fromWebContents(sender)
    const runtime = this.sources.getRuntime()
    return runtime && !runtime.isDestroyed() && window && this.sources.isChatWindow(window) ? runtime : undefined
  }
}
