import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { marketSourceOf } from '../libs/market-items'
import { useMarketItemUpdate } from './use-market-item-update'

const { acquireMarketItem } = vi.hoisted(() => ({ acquireMarketItem: vi.fn(async (_itemId: string) => {}) }))

vi.mock('../libs/market-items', async importOriginal => ({
  ...await importOriginal<typeof import('../libs/market-items')>(),
  acquireMarketItem,
}))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('vue-sonner', () => ({ toast: vi.fn() }))
// A signed-in user for whom Cloud turned on `market-card-updates`.
vi.mock('../stores/auth', () => ({ useAuthStore: () => ({ isAuthenticated: ref(true) }) }))
vi.mock('../stores/feature-flags', () => ({ useFeatureFlagsStore: () => ({ isEnabled: () => true }) }))

describe('useMarketItemUpdate', () => {
  const itemId = 'item-luna'
  // The account holds version 1 of the item, and the author published version 2.
  const source = marketSourceOf({ itemId, version: 1, latestVersion: 2 })

  beforeEach(() => {
    acquireMarketItem.mockClear()
  })

  it('replaces the item only after the user confirms', async () => {
    const updates = useMarketItemUpdate()

    updates.requestUpdate(source)

    expect(updates.pendingUpdate.value).toEqual(source)
    expect(acquireMarketItem).not.toHaveBeenCalled()

    await updates.confirmUpdate()

    expect(acquireMarketItem).toHaveBeenCalledExactlyOnceWith(itemId)
    expect(updates.pendingUpdate.value).toBeUndefined()
  })

  it('keeps the item as it is when the user cancels', async () => {
    const updates = useMarketItemUpdate()

    updates.requestUpdate(source)
    updates.cancelUpdate()
    // A late confirm, for example from a dialog that closes, finds nothing that waits.
    await updates.confirmUpdate()

    expect(updates.pendingUpdate.value).toBeUndefined()
    expect(acquireMarketItem).not.toHaveBeenCalled()
  })

  it('asks for nothing when the item has no newer version', () => {
    const updates = useMarketItemUpdate()

    updates.requestUpdate(marketSourceOf({ itemId, version: 2, latestVersion: 2 }))

    expect(updates.pendingUpdate.value).toBeUndefined()
  })
})
