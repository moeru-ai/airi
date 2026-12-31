import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAcquiredCharactersSince } from './market-acquisitions'

const listAcquisitions = vi.hoisted(() => vi.fn())

vi.mock('@proj-airi/cloud-client', () => ({
  marketUserServiceListMarketAcquisitions: listAcquisitions,
}))

function acquisition(id: string, kind: string, acquiredAt: string, content: unknown = { card: { name: `Card ${id}`, version: '1.0.0' } }) {
  return { item: { id, kind }, version: { content }, acquiredAt }
}

function answerPages(...pages: Array<{ acquisitions: unknown[], hasMore: boolean }>) {
  for (const page of pages)
    listAcquisitions.mockResolvedValueOnce({ data: page })
}

const options = { cloudUrl: 'https://cloud.example.com', fetch: globalThis.fetch }

describe('fetchAcquiredCharactersSince', () => {
  beforeEach(() => {
    listAcquisitions.mockReset()
  })

  it('reads every page on the first delivery and returns the characters oldest first', async () => {
    answerPages(
      { acquisitions: [acquisition('c', 'character', '2026-12-31T12:00:00Z'), acquisition('voice', 'voice', '2026-12-31T11:00:00Z')], hasMore: true },
      { acquisitions: [acquisition('a', 'character', '2026-12-30T12:00:00Z')], hasMore: false },
    )

    const page = await fetchAcquiredCharactersSince({ ...options, since: '' })

    expect(page.characters.map(character => character.itemId)).toEqual(['a', 'c'])
    expect(page.latestAcquiredAt).toBe('2026-12-31T12:00:00Z')
    expect(listAcquisitions.mock.calls.map(([call]) => call.query)).toEqual([
      { limit: 100, offset: 0 },
      { limit: 100, offset: 100 },
    ])
  })

  it('stops at the first acquisition that the last delivery already saw', async () => {
    answerPages({
      acquisitions: [
        acquisition('new', 'character', '2026-12-31T12:00:00.123456Z'),
        acquisition('old', 'character', '2026-12-31T10:00:00Z'),
      ],
      hasMore: true,
    })

    const page = await fetchAcquiredCharactersSince({ ...options, since: '2026-12-31T10:00:00Z' })

    expect(page.characters.map(character => character.itemId)).toEqual(['new'])
    expect(listAcquisitions).toHaveBeenCalledTimes(1)
  })

  it('keeps an acquisition that shares a millisecond with the last delivery', async () => {
    answerPages({
      acquisitions: [
        acquisition('later', 'character', '2026-12-31T10:00:00.123789Z'),
        acquisition('delivered', 'character', '2026-12-31T10:00:00.123456Z'),
      ],
      hasMore: false,
    })

    const page = await fetchAcquiredCharactersSince({ ...options, since: '2026-12-31T10:00:00.123456Z' })

    expect(page.characters.map(character => character.itemId)).toEqual(['later'])
  })

  it('returns nothing new and keeps the cursor when nothing is newer', async () => {
    answerPages({ acquisitions: [acquisition('old', 'character', '2026-12-31T10:00:00Z')], hasMore: false })

    const page = await fetchAcquiredCharactersSince({ ...options, since: '2026-12-31T10:00:00Z' })

    expect(page).toEqual({ characters: [], latestAcquiredAt: undefined })
  })

  it('skips an acquisition in an unknown shape and keeps the others', async () => {
    answerPages({
      acquisitions: [
        acquisition('broken', 'character', '2026-12-31T12:00:00Z', { card: { version: '1.0.0' } }),
        { item: { id: 'no-time', kind: 'character' } },
        acquisition('good', 'character', '2026-12-31T11:00:00Z'),
      ],
      hasMore: false,
    })

    const page = await fetchAcquiredCharactersSince({ ...options, since: '' })

    expect(page.characters.map(character => character.itemId)).toEqual(['good'])
    expect(page.latestAcquiredAt).toBe('2026-12-31T12:00:00Z')
  })
})
