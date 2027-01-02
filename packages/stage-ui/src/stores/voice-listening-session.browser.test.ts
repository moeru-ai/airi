import type { SpeechOutput } from '@proj-airi/core-agent'

import { Playback } from '@proj-airi/pipelines-audio'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { createI18n } from 'vue-i18n'

import { useChatSessionStore } from './chat/session-store'
import { useHearingStore } from './modules/hearing'
import { useSettingsAudioDevice } from './settings/audio-device'
import { useVoiceStore } from './voice'
import { useWakeWordDetectionStore } from './wake-word-detection'

// The model runs in a Worker and scores real speech. The browser microphone here plays a test tone, so every window counts as speech.
vi.mock('../workers/vad/silero-vad', () => ({
  SileroVad: class {
    async score() {
      return 1
    }

    async close() {}
  },
}))

const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  vi.restoreAllMocks()
  localStorage.clear()
})

/** Listens with a microphone that always hears speech, and returns the session of the input that the speech starts. */
async function sessionOfSpeech(shownSession?: () => string | undefined) {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  const hearing = useHearingStore(pinia)
  hearing.enabled = true
  hearing.activeTranscriptionProvider = 'browser-web-speech-api'
  hearing.inputMode = 'always-on'
  // The input stays open without a transcript, so the test can read its session.
  vi.spyOn(hearing, 'createTranscriber').mockReturnValue({ transcribe: () => new ReadableStream() })
  vi.spyOn(useWakeWordDetectionStore(pinia), 'start').mockReturnValue({ detect: async () => undefined, stop: () => {} } as never)
  useChatSessionStore(pinia).activeSessionId = 'stage'

  const output: SpeechOutput = {
    playback: new Playback({ nowMs: () => 0, play: () => ({ done: new Promise<{ throughMs: number }>(() => {}), stop: async () => ({ throughMs: 0 }) }) }),
    stream: async () => new ReadableStream(),
  }
  cleanups.push(voice.connectOutput(() => output))
  const devices = useSettingsAudioDevice(pinia)
  devices.initialize()
  expect(await devices.askPermission()).toBe(true)
  devices.enabled = true

  voice.startListening({ sessionId: shownSession })
  await expect.poll(() => voice.controller.activeInput, { timeout: 6000 }).toBeDefined()
  return voice.controller.activeInput!.sessionId
}

describe('speech while the voice host listens', () => {
  it('goes to the session that the host supplies', async () => {
    expect(await sessionOfSpeech(() => 'shown')).toBe('shown')
  })

  it('goes to the active session of the window when the host supplies none', async () => {
    expect(await sessionOfSpeech(() => undefined)).toBe('stage')
  })
})
