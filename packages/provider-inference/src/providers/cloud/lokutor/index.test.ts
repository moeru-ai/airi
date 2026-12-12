import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { getDefinedProvider } from '../../../index'
import { providerLokutorSpeech, providerLokutorTranscription } from './index'

const listVoices = providerLokutorSpeech.extraMethods!.listVoices!

const config = { apiKey: 'test-key', baseUrl: 'https://api.lokutor.com/v1/' }

describe('lokutor provider', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registers the speech and transcription definitions', () => {
    expect(getDefinedProvider('lokutor-speech')).toBe(providerLokutorSpeech)
    expect(getDefinedProvider('lokutor-transcription')).toBe(providerLokutorTranscription)
  })

  it('uses the Lokutor endpoint as the default base URL', async () => {
    const schema = await providerLokutorSpeech.createProviderConfig({ t: key => key })

    expect(z.parse(schema, { apiKey: 'test-key' })).toEqual(config)
  })

  it('reads the voice catalog and keeps one code for each language', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      voices: [
        { id: 'F1', name: 'Claire', gender: 'female', languages: ['en', 'es-ES', 'es-MX', 'ca', 'es'] },
        { id: 'M1', name: 'James', gender: 'male', languages: ['en'] },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    const provider = await providerLokutorSpeech.createProvider(config)
    const voices = await listVoices(config, provider)

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.lokutor.com/v1/audio/voices')
    expect(voices).toEqual([
      {
        id: 'F1',
        name: 'Claire (F1)',
        provider: 'lokutor-speech',
        gender: 'female',
        languages: [
          { code: 'en', title: 'English' },
          { code: 'es', title: 'Spanish' },
          { code: 'ca', title: 'Catalan' },
        ],
      },
      {
        id: 'M1',
        name: 'James (M1)',
        provider: 'lokutor-speech',
        gender: 'male',
        languages: [{ code: 'en', title: 'English' }],
      },
    ])
  })
})
