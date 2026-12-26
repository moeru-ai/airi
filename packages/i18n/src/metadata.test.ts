import { describe, expect, it, vi } from 'vitest'

import { hasMetadataTranslation, translateMetadata } from './index'

describe('metadata translation', () => {
  it('keeps a provider name that doubles as its key', () => {
    const translate = vi.fn(() => 'Another message')
    expect(translateMetadata(translate, 'Example', 'Example')).toBe('Example')
    expect(translate).not.toHaveBeenCalled()
  })

  it('passes the provider fallback to the translator for a separate key', () => {
    const translate = vi.fn((_key: string, fallback: string) => fallback)
    expect(translateMetadata(translate, 'providers.example.title', 'Example')).toBe('Example')
    expect(translate).toHaveBeenCalledWith('providers.example.title', 'Example')
  })

  it('preserves interpolation and plural selection for tool labels', () => {
    const translate = vi.fn(() => '2 items')
    translateMetadata(translate, 'tools.items', { count: 2 }, 2)
    expect(translate).toHaveBeenCalledWith('tools.items', { count: 2 }, 2)
  })

  it('checks English when the current locale lacks a tool label', () => {
    const exists = (key: string, locale?: string) => key === 'tools.items' && locale === 'en'
    expect(hasMetadataTranslation(exists, 'tools.items')).toBe(true)
    expect(hasMetadataTranslation(exists, 'tools.missing')).toBe(false)
  })
})
