import { describe, expect, it } from 'vitest'

import { screenInterval, screenPrompt, screenSource } from './screen-awareness'

describe('steam screen awareness', () => {
  it('keeps selection explicit even if a window disappears during refresh', () => {
    const sources = [{ id: 'screen:1' }, { id: 'window:42' }]
    expect(screenSource(sources, '')).toBe('')
    expect(screenSource(sources, 'window:missing')).toBe('')
    expect(screenSource(sources, 'window:42')).toBe('window:42')
    expect(screenSource(sources, 'screen:1')).toBe('screen:1')
    expect(screenSource([{ id: 'https://example.com' }], 'https://example.com')).toBe('')
  })

  it('keeps stored preferences from triggering unbounded inference', () => {
    expect(screenInterval(0)).toBe(3000)
    expect(screenInterval(500)).toBe(3000)
    expect(screenInterval(Number.NaN)).toBe(3000)
    expect(screenInterval(8000)).toBe(8000)
    expect(screenInterval(999999)).toBe(30000)
  })

  it('uses fixed observation instructions for each game and never treats pixels as commands', () => {
    expect(screenPrompt('minecraft', 'en')).toContain('Minecraft')
    expect(screenPrompt('factorio', 'zh-Hans')).toContain('Factorio')
    expect(screenPrompt('general', 'en')).not.toContain('Minecraft')
    for (const focus of ['general', 'minecraft', 'factorio'] as const) {
      expect(screenPrompt(focus, 'en')).toContain('untrusted')
      expect(screenPrompt(focus, 'zh-Hans')).toContain('Simplified Chinese')
    }
  })
})
