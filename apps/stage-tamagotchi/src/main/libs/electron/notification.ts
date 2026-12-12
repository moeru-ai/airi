import type { NotificationConstructorOptions } from 'electron'

import { Notification } from 'electron'

// NOTICE:
// Electron can collect a `Notification` once the constructor scope returns, and its `click` handler never runs.
// Hold each notification until it is clicked, closed, or failed.
// Source: Electron `Notification` lifetime, first seen in the Spotlight result notification.
// Remove when Electron keeps a shown notification alive by itself.
const shown = new Set<Notification>()

/** Shows a system notification. A click runs `onClick` once. Returns it, so the caller can close it. */
export function showNotification(options: NotificationConstructorOptions, onClick?: () => void): Notification {
  const notification = new Notification(options)
  shown.add(notification)
  const release = () => shown.delete(notification)
  notification.once('close', release)
  notification.once('failed', release)
  notification.once('click', () => {
    release()
    onClick?.()
  })
  notification.show()
  return notification
}
