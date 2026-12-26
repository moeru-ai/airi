import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useHostLocale } from './locale'

const localeStorageKey = 'settings/language'

describe('kirie host locale', () => {
  beforeEach(() => {
    localStorage.removeItem(localeStorageKey)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.removeItem(localeStorageKey)
  })

  it('returns no locale when renderer storage is empty', async () => {
    await expect(useHostLocale().get()).resolves.toBeUndefined()
  })

  it('persists and reads the renderer locale', async () => {
    const locale = useHostLocale()

    await locale.set('ja')

    expect(localStorage.getItem(localeStorageKey)).toBe('ja')
    await expect(locale.get()).resolves.toBe('ja')
  })

  // The profile settings hold the locale. `localStorage` only keeps a copy for the first paint of the page.
  it('keeps the locale when the copy for the first paint cannot be written', async () => {
    const error = new DOMException('Locale storage is full.', 'QuotaExceededError')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw error
    })
    const locale = useHostLocale()

    await expect(locale.set('ja')).resolves.toBeUndefined()
    await expect(locale.get()).resolves.toBe('ja')
  })
})
