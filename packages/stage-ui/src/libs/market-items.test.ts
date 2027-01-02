import { describe, expect, it } from 'vitest'

import { marketSourceOf, marketTermKeys } from './market-items'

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

describe('marketTermKeys', () => {
  it('reads the usage terms of a source as four lines in the order of the market page', () => {
    const source = marketSourceOf({ itemId: 'avatar', version: 1, terms: { redistribution: false, modification: 'share', commercialUse: true, attribution: false } })

    expect(source?.terms).toBeDefined()
    expect(marketTermKeys(source!.terms!)).toEqual([
      'settings.pages.card.market.terms.redistribution.forbidden',
      'settings.pages.card.market.terms.modification.share',
      'settings.pages.card.market.terms.commercial_use.allowed',
      'settings.pages.card.market.terms.attribution.not_required',
    ])
  })

  it('gives no source when the terms have an unknown shape', () => {
    expect(marketSourceOf({ itemId: 'avatar', version: 1, terms: { modification: 'remix' } })).toBeUndefined()
  })
})
