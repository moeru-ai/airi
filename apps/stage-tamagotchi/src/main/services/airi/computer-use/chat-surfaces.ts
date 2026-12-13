import type { WebContents } from 'electron'

import { BrowserWindow } from 'electron'

/** Only the chat windows of the Runtime, and the Runtime itself, read and change the approvals of the desktop tools. */
export class ChatSurfaces {
  constructor(private readonly sources: {
    getRuntime: () => WebContents | undefined
    isChatWindow: (window: BrowserWindow) => boolean
  }) {}

  runtime(): { webContents: WebContents, window: BrowserWindow } | undefined {
    const webContents = this.sources.getRuntime()
    const window = webContents && !webContents.isDestroyed() ? BrowserWindow.fromWebContents(webContents) : null
    return webContents && window && !window.isDestroyed() ? { webContents, window } : undefined
  }

  windows(scope: 'all' | 'chat' = 'all'): BrowserWindow[] {
    const runtime = scope === 'all' ? this.sources.getRuntime() : undefined
    return BrowserWindow.getAllWindows().filter(window => !window.isDestroyed() && (this.sources.isChatWindow(window) || window.webContents === runtime))
  }

  admits(sender: WebContents): boolean {
    const window = BrowserWindow.fromWebContents(sender)
    return Boolean(window && !window.isDestroyed() && (this.sources.isChatWindow(window) || sender === this.sources.getRuntime()))
  }

  /** Only a chat window changes the grants of the Runtime. */
  runtimeFor(sender: WebContents): WebContents | undefined {
    const window = BrowserWindow.fromWebContents(sender)
    const runtime = this.sources.getRuntime()
    return runtime && !runtime.isDestroyed() && window && this.sources.isChatWindow(window) ? runtime : undefined
  }
}
