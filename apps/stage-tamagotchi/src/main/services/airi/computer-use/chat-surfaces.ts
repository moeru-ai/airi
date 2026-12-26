import type { WebContents } from 'electron'

import { BrowserWindow } from 'electron'

/** Only the chat windows of the Runtime, and the Runtime itself, read and change the approvals of the desktop tools. */
export class ChatSurfaces {
  private readonly receiptFollowers = new WeakSet<BrowserWindow>()

  constructor(private readonly sources: {
    getRuntime: () => WebContents | undefined
    isChatWindow: (window: BrowserWindow) => boolean
  }) {}

  runtime(): { webContents: WebContents, window: BrowserWindow } | undefined {
    const webContents = this.sources.getRuntime()
    const window = webContents && !webContents.isDestroyed() ? BrowserWindow.fromWebContents(webContents) : null
    return webContents && window && !window.isDestroyed() ? { webContents, window } : undefined
  }

  windows(): BrowserWindow[] {
    const runtime = this.sources.getRuntime()
    return BrowserWindow.getAllWindows().filter(window => !window.isDestroyed() && (this.sources.isChatWindow(window) || window.webContents === runtime))
  }

  /**
   * Stage confirms its own receipt, even in fullscreen chat.
   * Revocation also reaches the followers that no longer show a chat.
   */
  receiptWindows(runtimeId: number, change: 'deliver' | 'revoke'): BrowserWindow[] {
    const followers = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()
      && (this.sources.isChatWindow(window) || (change === 'revoke' && this.receiptFollowers.has(window)))
      && window.webContents.id !== runtimeId)
    if (change === 'deliver') {
      for (const window of followers)
        this.receiptFollowers.add(window)
    }
    return followers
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
