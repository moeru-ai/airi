/**
 * Write-only `localStorage` mirror strictly for pre-JS `index.html` first-paint hints
 * (`vueuse-color-scheme`, `settings/theme/colors/hue`, `settings/language`).
 *
 * IndexedDB (`profile-<id>.settings`) is the sole source of truth. These mirror keys are never read back
 * by business logic and are overwritten whenever the active profile hydrates or changes.
 */
export type AntiFoucMirrorKey = 'vueuse-color-scheme' | 'settings/theme/colors/hue' | 'settings/language'

export const ANTI_FOUC_STORAGE_KEYS = {
  colorScheme: 'vueuse-color-scheme',
  hue: 'settings/theme/colors/hue',
  language: 'settings/language',
} as const

export const ANTI_FOUC_MIRROR_KEYS: readonly AntiFoucMirrorKey[] = Object.values(ANTI_FOUC_STORAGE_KEYS)

export function writeAntiFoucMirror(key: AntiFoucMirrorKey, value: unknown): void {
  if (typeof globalThis.localStorage === 'undefined')
    return

  try {
    if (value === null || value === undefined || value === '')
      globalThis.localStorage.removeItem(key)
    else
      globalThis.localStorage.setItem(key, String(value))
  }
  catch {}
}

export function clearAntiFoucMirrors(): void {
  if (typeof globalThis.localStorage === 'undefined')
    return

  for (const key of ANTI_FOUC_MIRROR_KEYS) {
    try {
      globalThis.localStorage.removeItem(key)
    }
    catch {}
  }
}
