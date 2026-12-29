import type { ProviderTranslator } from '@proj-airi/provider-inference'

import type { StageProviderId } from './registry'

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'

import { resolveProviderAttributes } from '../attributes'
import { providerAliyunNlsTranscription } from './aliyun-nls'
import {
  providerAppLocalAudioSpeech,
  providerAppLocalAudioTranscription,
  providerBrowserLocalAudioSpeech,
  providerBrowserLocalAudioTranscription,
} from './local-audio'
import { getDefinedProvider, listProviders } from './registry'

import './index'

vi.mock('@proj-airi/stage-shared/webgpu', async importOriginal => ({
  ...await importOriginal<typeof import('@proj-airi/stage-shared/webgpu')>(),
  isWebGPUSupported: async () => true,
}))

const translate = ((key: string) => key) as ProviderTranslator

function getRequiredProvider(id: string) {
  const provider = getDefinedProvider(id)
  if (!provider)
    throw new Error(`Provider definition "${id}" is not registered.`)

  return provider
}

describe('migrated provider definitions', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  // ROOT CAUSE:
  //
  // The provider followed the shared browser capability helper, so it showed up
  // available on a capable browser, while its settings page was still a
  // placeholder.
  //
  // Before, isAvailableBy: isBrowserAndMemoryEnough.
  //
  // We fixed this by overriding it with a fixed false for this provider only.
  // https://github.com/moeru-ai/airi/issues/2297
  it('hides the browser local transcription provider until its settings page exists (Issue #2297)', async () => {
    expect(await providerBrowserLocalAudioTranscription.isAvailableBy?.()).toBe(false)
  })

  // https://github.com/moeru-ai/airi/issues/1342
  //
  // ROOT CAUSE:
  //
  // The availability checks tested only the runtime, not the settings page.
  // The desktop app and browsers with WebGPU listed providers that users
  // cannot configure, because their settings pages are placeholders.
  //
  // We fixed this by returning false until each settings page exists.
  it.each([
    providerAppLocalAudioSpeech,
    providerAppLocalAudioTranscription,
  ])('hides $id in the desktop app until its settings page exists (Issue #1342)', async (provider) => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'electron')

    expect(await provider.isAvailableBy?.()).toBe(false)
  })

  // https://github.com/moeru-ai/airi/issues/1342
  it('hides browser-local-audio-speech in a browser with WebGPU until its settings page exists (Issue #1342)', async () => {
    vi.stubEnv('RUNTIME_ENVIRONMENT', 'browser')

    expect(await providerBrowserLocalAudioSpeech.isAvailableBy?.()).toBe(false)
  })

  it('exposes a closed provider id union to stage-ui consumers', () => {
    expectTypeOf<'openai'>().toExtend<StageProviderId>()
    expectTypeOf<'official-provider'>().toExtend<StageProviderId>()
    expectTypeOf<'apple-vision'>().toExtend<StageProviderId>()
    expectTypeOf<string>().not.toExtend<StageProviderId>()
  })

  it('returns no definition for an unknown runtime provider id', () => {
    expect(getDefinedProvider('unknown-provider')).toBeUndefined()
  })

  it('registers every provider that moved out of the legacy store', () => {
    const providerIds = [
      'speech-noop',
      'app-local-audio-speech',
      'app-local-audio-transcription',
      'browser-local-audio-speech',
      'browser-local-audio-transcription',
      'openai-audio-speech',
      'openai-compatible-audio-speech',
      'openai-audio-transcription',
      'openai-compatible-audio-transcription',
      'aliyun-nls-transcription',
      'browser-web-speech-api',
      'elevenlabs',
      'deepgram-tts',
      'microsoft-speech',
      'index-tts-vllm',
      'alibaba-cloud-model-studio',
      'volcengine',
      'minimax-speech',
      'openrouter-audio-speech',
      'mimo-audio-speech',
      'comet-api-speech',
      'comet-api-transcription',
      'mimo-audio-transcription',
      'player2-speech',
      'kokoro-local',
      'google-gemini-audio-speech',
      'google-gemini-transcription',
      'voicevox',
      'aivis-speech',
    ]

    for (const providerId of providerIds)
      expect(getDefinedProvider(providerId), providerId).toBeDefined()
  })

  // https://github.com/moeru-ai/airi/issues/3432
  it('lists Volcengine Agent Plan as a paid cloud chat provider (Issue #3432)', () => {
    expect(listProviders().find(provider => provider.id === 'volcengine-agent-plan')?.tasks).toEqual(['chat'])
    expect(resolveProviderAttributes({ id: 'volcengine-agent-plan' })).toEqual({ pricing: 'paid', deployment: 'cloud' })
  })

  it('creates the no-op speech provider through ProviderDefinition', async () => {
    const definition = getRequiredProvider('speech-noop')
    const provider = await definition.createProvider({})

    expect(provider).toHaveProperty('speech')
    if (!('speech' in provider))
      throw new Error('speech-noop provider does not expose speech')

    const response = await provider.speech('noop')({ input: '', voice: '' })
    expect(response.status).toBe(200)
  })

  it('keeps local audio providers split by inference task', () => {
    expect(providerAppLocalAudioSpeech.tasks).toContain('text-to-speech')
    expect(providerBrowserLocalAudioSpeech.tasks).toContain('text-to-speech')
    expect(providerAppLocalAudioTranscription.tasks).toContain('speech-to-text')
    expect(providerBrowserLocalAudioTranscription.tasks).toContain('speech-to-text')
    expect(providerAppLocalAudioTranscription.capabilities?.transcription).toEqual({
      protocol: 'http',
      generateOutput: true,
      streamOutput: false,
      streamInput: false,
    })
  })

  it('uses all Aliyun NLS credentials to require automatic validation', async () => {
    // ROOT CAUSE:
    //
    // The settings composable used a fixed list of common credential fields.
    // This list did not include the three Aliyun NLS credential fields.
    // The provider definition now owns the automatic validation condition.
    expect(await providerAliyunNlsTranscription.validationRequiredWhen?.({
      accessKeyId: 'test-access-key-id',
      accessKeySecret: 'test-access-key-secret',
      appKey: '',
      region: 'cn-shanghai',
    })).toBe(false)
    expect(await providerAliyunNlsTranscription.validationRequiredWhen?.({
      accessKeyId: 'test-access-key-id',
      accessKeySecret: 'test-access-key-secret',
      appKey: 'test-app-key',
      region: 'cn-shanghai',
    })).toBe(true)
  })

  it('keeps the local audio base URL validation in the definition', async () => {
    const validator = await providerAppLocalAudioSpeech.validators?.validateConfig?.[0]({ t: translate })

    const missing = await validator?.validator({}, { t: translate })
    const configured = await validator?.validator({ baseUrl: 'http://localhost:1234/v1/' }, { t: translate })

    expect(missing?.valid).toBe(false)
    expect(missing?.reason).toContain('Base URL is required.')
    expect(configured?.valid).toBe(true)
  })

  it('describes Web Speech API streaming support without runtime state', async () => {
    const definition = getRequiredProvider('browser-web-speech-api')
    const defaults = z.parse(await definition.createProviderConfig({ t: translate }), {})

    expect(defaults).toEqual({
      language: 'en-US',
      continuous: true,
      interimResults: true,
      maxAlternatives: 1,
    })
    expect(definition.capabilities?.transcription).toEqual({
      protocol: 'http',
      generateOutput: false,
      streamOutput: true,
      streamInput: true,
    })
    expect(await definition.isAvailableBy?.()).toBe(false)
  })

  it('keeps ElevenLabs configuration and model discovery in the definition', async () => {
    const definition = getRequiredProvider('elevenlabs')
    const defaults = z.parse(await definition.createProviderConfig({ t: translate }), { apiKey: 'test' })
    const provider = await definition.createProvider(defaults)
    const models = await definition.extraMethods?.listModels?.(defaults, provider)

    expect(defaults).toMatchObject({
      baseUrl: 'https://unspeech.hyp3r.link/v1/',
      voiceSettings: {
        similarityBoost: 0.75,
        stability: 0.5,
      },
    })
    expect(models?.length).toBeGreaterThan(0)
    expect(models?.every(model => model.provider === 'elevenlabs')).toBe(true)
  })
})
