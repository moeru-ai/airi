/**
 * Direct `localStorage` handle for cross-window sidecars that must stay outside IndexedDB.
 * Returns `undefined` when the browser denies storage access.
 */
export function rawLocalStorage(): Storage | undefined {
  try {
    return globalThis.localStorage
  }
  catch {
    return undefined
  }
}
