import { afterEach, describe, expect, it, vi } from 'vitest'

import { requestPersistentStorage } from './persistence'

function stubStorage(storage: Partial<StorageManager> | undefined): void {
  vi.stubGlobal('navigator', storage ? { storage } : {})
}

describe('requestPersistentStorage', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not ask again when the browser already keeps the data', async () => {
    const persist = vi.fn<() => Promise<boolean>>()
    stubStorage({ persisted: async () => true, persist })

    await expect(requestPersistentStorage()).resolves.toBe('persisted')
    expect(persist).not.toHaveBeenCalled()
  })

  it('returns the answer of the browser', async () => {
    stubStorage({ persisted: async () => false, persist: async () => true })
    await expect(requestPersistentStorage()).resolves.toBe('persisted')

    stubStorage({ persisted: async () => false, persist: async () => false })
    await expect(requestPersistentStorage()).resolves.toBe('best-effort')
  })

  it('reports a runtime without the Storage API', async () => {
    stubStorage(undefined)
    await expect(requestPersistentStorage()).resolves.toBe('unsupported')
  })

  it('treats a failed request as best-effort', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    stubStorage({ persisted: async () => false, persist: async () => Promise.reject(new Error('denied')) })

    await expect(requestPersistentStorage()).resolves.toBe('best-effort')
  })
})
