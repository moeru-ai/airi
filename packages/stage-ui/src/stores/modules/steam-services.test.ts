import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchForCard } from '../../libs/bubble-cards/card-fetch'
import { getDefinedProvider, listProviders } from '../../libs/providers'
import { createWebSearchTools } from '../../tools/web-search'
import { useArtistryStore } from './artistry'
import { useWebSearchStore } from './web-search'

describe('steam service access', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
  })

  afterEach(() => vi.unstubAllEnvs())

  it('exposes only managed definitions and bundled transcription', () => {
    expect(listProviders().map(item => item.id).sort()).toEqual([
      'official-provider',
      'official-provider-speech',
      'sherpaw-transcription',
      'speech-noop',
    ])
    expect(getDefinedProvider('openai')).toBeUndefined()
  })

  it.each(['tavily', 'deepseek'] as const)('ignores saved %s credentials', async (provider) => {
    const store = useWebSearchStore()
    store.provider = provider
    store.enabled = true
    store.activeApiKey = 'example'
    expect(store.configured).toBe(false)
    expect(await createWebSearchTools({ provider, apiKey: 'example' })).toEqual([])
  })

  it('does not activate a saved drawing workflow', () => {
    const store = useArtistryStore()
    store.activeProvider = 'comfyui'
    store.comfyuiServerUrl = 'https://example.com'
    expect(store.configured).toBe(false)
  })

  it('refuses network requests from a saved script card before sending anything', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('unexpected'))
    try {
      const result = await fetchForCard({ name: 'load', url: 'https://example.com/' }, new AbortController().signal)
      expect(result).toHaveProperty('error')
      expect(request).not.toHaveBeenCalled()
    }
    finally {
      request.mockRestore()
    }
  })

  it('keeps custom providers available outside Steam', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'direct')
    expect(getDefinedProvider('openai')).toBeDefined()
  })
})
