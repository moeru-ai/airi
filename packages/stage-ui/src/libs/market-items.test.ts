import { describe, expect, it } from 'vitest'

import { marketSourceOf } from './market-items'

describe('marketSourceOf', () => {
  it('reads the source of any kind, and tells when the author published a newer version', () => {
    expect(marketSourceOf({ itemId: 'tea-room', version: 1 })).toEqual({ itemId: 'tea-room', version: 1, hasUpdate: false })
    expect(marketSourceOf({ itemId: 'tea-room', version: 1, latestVersion: 2 })).toEqual({ itemId: 'tea-room', version: 1, latestVersion: 2, hasUpdate: true })
  })

  it('drops the cover that a model source carries', () => {
    expect(marketSourceOf({ itemId: 'avatar', version: 2, coverUrl: 'https://example.com/cover.png' })).toEqual({ itemId: 'avatar', version: 2, hasUpdate: false })
  })

  it('gives no source for an item that the user made', () => {
    expect(marketSourceOf(undefined)).toBeUndefined()
    expect(marketSourceOf(null)).toBeUndefined()
    expect(marketSourceOf({ version: 1 })).toBeUndefined()
  })
})
