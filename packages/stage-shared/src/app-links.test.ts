import { describe, expect, it } from 'vitest'

import { resolveAppLinkRoute } from './app-links'

describe('resolveAppLinkRoute', () => {
  it('returns the route of a settings link on the AIRI web host', () => {
    expect(resolveAppLinkRoute('https://airi.moeru.ai/settings')).toBe('/settings')
    expect(resolveAppLinkRoute('https://airi.moeru.ai/settings/flux')).toBe('/settings/flux')
  })

  it('keeps the query and the hash', () => {
    expect(resolveAppLinkRoute('https://airi.moeru.ai/settings/flux?tab=plans#top')).toBe('/settings/flux?tab=plans#top')
  })

  it('leaves other paths of the AIRI host to the browser', () => {
    expect(resolveAppLinkRoute('https://airi.moeru.ai/')).toBeUndefined()
    expect(resolveAppLinkRoute('https://airi.moeru.ai/docs/en/about/terms')).toBeUndefined()
    // A path that only starts with the same letters is not a settings page.
    expect(resolveAppLinkRoute('https://airi.moeru.ai/settingsx')).toBeUndefined()
  })

  it('leaves other hosts and plain HTTP to the browser', () => {
    expect(resolveAppLinkRoute('https://example.com/settings/flux')).toBeUndefined()
    expect(resolveAppLinkRoute('https://airi.moeru.ai.example.com/settings')).toBeUndefined()
    expect(resolveAppLinkRoute('http://airi.moeru.ai/settings')).toBeUndefined()
  })

  it('returns undefined for a malformed URL or another scheme', () => {
    expect(resolveAppLinkRoute('not a url')).toBeUndefined()
    expect(resolveAppLinkRoute('javascript:alert(1)')).toBeUndefined()
  })

  it('accepts an extra origin that serves the same web app', () => {
    expect(resolveAppLinkRoute('http://localhost:5173/settings/memory', ['http://localhost:5173'])).toBe('/settings/memory')
    expect(resolveAppLinkRoute('http://localhost:5173/settings/memory')).toBeUndefined()
  })
})
