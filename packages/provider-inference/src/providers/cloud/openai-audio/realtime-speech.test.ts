import { describe, expect, it } from 'vitest'

import { providerOpenAIAudioSpeech } from './index'
import { OPENAI_REALTIME_SPEECH_MODEL, resolveOpenAIRealtimeSpeechModel, toRealtimeUrl } from './realtime-speech'

describe('openai realtime speech', () => {
  it('maps the shut-down Speech API models to the Realtime replacement', () => {
    for (const model of ['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15', '', undefined])
      expect(resolveOpenAIRealtimeSpeechModel(model)).toBe(OPENAI_REALTIME_SPEECH_MODEL)
    expect(resolveOpenAIRealtimeSpeechModel('gpt-realtime-2.1')).toBe('gpt-realtime-2.1')
  })

  it('derives the WebSocket URL from the base URL', () => {
    expect(toRealtimeUrl('http://192.0.2.1:8080/v1/', 'gpt-realtime-2.1')).toBe('ws://192.0.2.1:8080/v1/realtime?model=gpt-realtime-2.1')
  })

  it('lists only Realtime models and voices', async () => {
    const listModels = providerOpenAIAudioSpeech.extraMethods!.listModels!
    const listVoices = providerOpenAIAudioSpeech.extraMethods!.listVoices!
    const config = { apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1/' }
    const provider = await providerOpenAIAudioSpeech.createProvider(config)

    const models = await listModels(config, provider)
    expect(models.map(model => model.id)).toEqual([OPENAI_REALTIME_SPEECH_MODEL, 'gpt-realtime-2.1'])

    const voices = await listVoices(config, provider)
    expect(voices.map(voice => voice.id)).not.toContain('fable')
    expect(voices.map(voice => voice.id)).toContain('marin')
    // A user who saved tts-1 still sees the voices in the speech module, which filters by the saved model.
    expect(voices.find(voice => voice.id === 'alloy')!.compatibleModels).toContain('tts-1')
  })
})
