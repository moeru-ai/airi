/**
 * The result of a persistent storage request.
 *
 * - `persisted`: the browser keeps the data of this origin until the user removes it.
 * - `best-effort`: the browser can still remove the data when the disk is low.
 * - `unsupported`: the runtime has no Storage API, for example some mobile web views.
 */
export type PersistentStorageState = 'persisted' | 'best-effort' | 'unsupported'

interface PersistentStorageManager {
  persisted: () => Promise<boolean>
  persist: () => Promise<boolean>
}

function storageManager(): PersistentStorageManager | undefined {
  const storage = globalThis.navigator?.storage
  if (typeof storage?.persist !== 'function' || typeof storage.persisted !== 'function')
    return undefined
  return storage
}

/**
 * Asks the browser to keep the local data of this origin when the disk is low.
 *
 * Without this grant, IndexedDB data is "best-effort": the browser can remove all data of the site at once.
 * Chromium decides without a prompt, from signals such as an installed app or site engagement.
 * Firefox shows a prompt. Safari can answer `false` every time.
 *
 * Use when:
 * - The local profile databases hold user data, that is, after the client storage starts
 *
 * Returns:
 * - The state after the request. A failed request returns `best-effort`.
 *
 * @see https://developer.mozilla.org/docs/Web/API/StorageManager/persist
 */
export async function requestPersistentStorage(): Promise<PersistentStorageState> {
  const storage = storageManager()
  if (!storage)
    return 'unsupported'

  try {
    if (await storage.persisted())
      return 'persisted'
    return await storage.persist() ? 'persisted' : 'best-effort'
  }
  catch (error) {
    console.warn('[client-storage] Persistent storage request failed:', error)
    return 'best-effort'
  }
}

let persistentStorageRequestScheduled = false

/**
 * Requests persistent storage once, at the first user interaction of this page.
 *
 * Firefox shows its prompt for the request. A prompt right after a gesture has context, and a prompt on page load
 * has none. Chromium and Safari do not prompt, so the wait costs nothing there.
 * Each page start asks again until the browser grants it, because Chromium can grant it later as engagement grows.
 */
export function schedulePersistentStorageRequest(): void {
  if (persistentStorageRequestScheduled || !storageManager() || typeof globalThis.addEventListener !== 'function')
    return
  persistentStorageRequestScheduled = true

  const events = ['pointerdown', 'keydown'] as const
  const request = () => {
    for (const event of events)
      globalThis.removeEventListener(event, request, true)
    void requestPersistentStorage()
  }
  for (const event of events)
    globalThis.addEventListener(event, request, { capture: true, passive: true })
}
