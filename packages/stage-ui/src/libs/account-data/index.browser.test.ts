import { afterEach, describe, expect, it, vi } from 'vitest'

import { claimAccountData, clearAccountData } from '.'
import { accountDataRepo } from '../../database/repos/account-data.repo'

/** A feature whose local data is one list of names. */
function createFeature(initial: string[] = []) {
  let local = initial
  return {
    read: () => local,
    write: (names: string[]) => {
      local = names
    },
    handlers: {
      capture: vi.fn(() => [...local]),
      restore: vi.fn(async (names: string[] | undefined) => {
        local = names ?? []
      }),
    },
  }
}

describe('claimAccountData', () => {
  afterEach(async () => {
    await clearAccountData()
  })

  it('lets the first account that signs in take the data from before the sign-in', async () => {
    const feature = createFeature(['Luna'])

    expect(await claimAccountData('names', 'account-a', feature.handlers)).toBe('adopted')
    expect(await claimAccountData('names', 'account-a', feature.handlers)).toBe('kept')

    expect(feature.read()).toEqual(['Luna'])
    expect(feature.handlers.restore).not.toHaveBeenCalled()
  })

  it('gives another account its own data, and brings the data of the first account back', async () => {
    const feature = createFeature(['Luna'])
    await claimAccountData('names', 'account-a', feature.handlers)

    expect(await claimAccountData('names', 'account-b', feature.handlers)).toBe('switched')
    expect(feature.read()).toEqual([])
    expect(feature.handlers.restore).toHaveBeenLastCalledWith(undefined, 'account-b')

    feature.write(['Kai'])
    expect(await claimAccountData('names', 'account-a', feature.handlers)).toBe('switched')
    expect(feature.read()).toEqual(['Luna'])

    expect(await claimAccountData('names', 'account-b', feature.handlers)).toBe('switched')
    expect(feature.read()).toEqual(['Kai'])
    // The data of the account that is back leaves the store, so a later sign-out cannot bring an old copy back.
    expect(await accountDataRepo.getArchive('names', 'account-b')).toBeUndefined()
  })

  it('keeps the data of each feature apart', async () => {
    const names = createFeature(['Luna'])
    const keys = createFeature(['sk-a'])
    await claimAccountData('names', 'account-a', names.handlers)
    await claimAccountData('keys', 'account-a', keys.handlers)

    await claimAccountData('keys', 'account-b', keys.handlers)

    expect(keys.read()).toEqual([])
    expect(names.read()).toEqual(['Luna'])
    expect(await accountDataRepo.getOwner('names')).toEqual({ owner: 'account-a' })
  })

  // The app can close between the restore and the owner record.
  it('finishes a switch that stopped halfway without storing the half-switched data', async () => {
    const feature = createFeature(['Luna'])
    await claimAccountData('names', 'account-a', feature.handlers)
    feature.handlers.restore.mockImplementationOnce(async (names: string[] | undefined) => {
      feature.write(names ?? ['half'])
      throw new Error('closed')
    })

    await expect(claimAccountData('names', 'account-b', feature.handlers)).rejects.toThrow('closed')
    feature.handlers.capture.mockClear()

    expect(await claimAccountData('names', 'account-a', feature.handlers)).toBe('switched')
    expect(feature.handlers.capture).not.toHaveBeenCalled()
    expect(feature.read()).toEqual(['Luna'])
    expect(await accountDataRepo.getOwner('names')).toEqual({ owner: 'account-a' })
  })

  describe('a device from before the owner record', () => {
    it('stores the data for the account that synchronized it, when another account signs in', async () => {
      const feature = createFeature(['Luna'])
      const handlers = { ...feature.handlers, previousAccounts: async () => ['account-a'] }

      expect(await claimAccountData('names', 'account-b', handlers)).toBe('switched')
      expect(feature.read()).toEqual([])

      expect(await claimAccountData('names', 'account-a', handlers)).toBe('switched')
      expect(feature.read()).toEqual(['Luna'])
    })

    it('lets an account that synchronized here take the data', async () => {
      const feature = createFeature(['Luna'])
      const handlers = { ...feature.handlers, previousAccounts: async () => ['account-b', 'account-a'] }

      expect(await claimAccountData('names', 'account-a', handlers)).toBe('adopted')
      expect(feature.read()).toEqual(['Luna'])
    })
  })
})
