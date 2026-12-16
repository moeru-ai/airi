import type { WebContents } from 'electron'

/**
 * The life of each Runtime document. A navigation of the main frame, a crashed renderer, or a closed window ends it, and
 * `onEnd` ends the waiting actions of that sender. The next document of the same sender gets a new signal.
 */
export class RuntimeDocuments {
  private readonly documents = new WeakMap<WebContents, AbortController>()

  constructor(private readonly onEnd: (senderId: number) => void) {}

  /** Aborts when the current document of the sender ends. */
  signal(sender: WebContents): AbortSignal {
    const observed = this.documents.get(sender)
    if (observed)
      return observed.signal
    const document = new AbortController()
    const senderId = sender.id
    this.documents.set(sender, document)
    const end = () => {
      this.documents.get(sender)?.abort()
      this.documents.set(sender, new AbortController())
      this.onEnd(senderId)
    }
    sender.once('destroyed', end)
    sender.on('render-process-gone', end)
    sender.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument)
        end()
    })
    return document.signal
  }
}
