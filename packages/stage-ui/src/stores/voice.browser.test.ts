import type { SpeechAudio, SpeechOutput } from '@proj-airi/core-agent'

import { defineInvoke } from '@moeru/eventa'
import { BrowserPlayback } from '@proj-airi/audio/browser'
import { toWav } from '@proj-airi/audio/encoding'
import { Playback } from '@proj-airi/pipelines-audio'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import { createI18n } from 'vue-i18n'

import { getSpeechBusContext, voiceInputLevel, voiceLevelMonitor, voiceSpeechCommand } from '../services/speech/bus'
import { useLlmStreamingControlStore } from './ai/chat-llm/streaming-control'
import { useAudioContext, useSpeakingStore } from './audio'
import { useChatStore } from './chat'
import { useSpeechStore } from './modules/speech'
import { useSettingsAudioDevice } from './settings/audio-device'
import { useVoiceStore } from './voice'

const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  vi.restoreAllMocks()
  localStorage.clear()
})

// https://github.com/moeru-ai/airi/issues/3153
// ROOT CAUSE:
// Cancelling a response also cancels chat generation and tool handlers. Disabling speech now cancels only its producers and playback.
it.each(['local', 'remote'] as const)('issue #3153: disabling %s speech preserves the chat turn and its tool handlers', async (source) => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  const container = document.createElement('div')
  app.mount(container)
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  const settings = useSpeechStore(pinia)
  settings.enabled = true
  const cancelChat = vi.spyOn(useChatStore(pinia), 'cancelTurn')
  const control = useLlmStreamingControlStore(pinia)
  const turn = { sessionId: 'alice', turnId: `speech-disabled-${source}` }
  const generation = control.beginTurn({ turnId: turn.turnId })
  const tool = vi.fn()
  generation.on({ name: 'test.continue', prompt: 'Continue the task.' }, tool)

  const stopped = vi.fn(async () => ({ throughMs: 10 }))
  const played = vi.fn(() => ({ done: new Promise<{ throughMs: number }>(() => {}), stop: stopped }))
  let synthesisSignal: AbortSignal | undefined
  const output: SpeechOutput = {
    playback: new Playback({ nowMs: () => 0, play: played }),
    stream: async (_text, signal) => {
      synthesisSignal = signal
      return new ReadableStream({ start(controller) {
        controller.enqueue({ audio: new Blob(['speech']), text: 'Hello.' })
      } })
    },
  }
  cleanups.push(voice.connectOutput(() => output))
  const command = defineInvoke(getSpeechBusContext(), voiceSpeechCommand)
  const producer = { originId: 'chat-window', producerId: 'answer', turn }
  if (source === 'local') {
    voice.startResponse(turn)
    await voice.getSpeech(turn)!.write('Hello.')
  }
  else {
    await command({ ...producer, type: 'open', purpose: 'answer' })
    await command({ ...producer, type: 'text', value: 'Hello.' })
  }
  await expect.poll(() => played.mock.calls.length).toBe(1)

  settings.enabled = false

  expect(cancelChat).not.toHaveBeenCalled()
  expect(voice.activeTurns).toEqual([turn])
  await expect.poll(() => synthesisSignal?.aborted).toBe(true)
  await expect.poll(() => stopped.mock.calls.length).toBe(1)
  await control.dispatchWith('<|CALL ["test.continue"]|>', { turnId: turn.turnId })
  expect(tool).toHaveBeenCalledOnce()
  if (source === 'local')
    expect(await voice.getSpeech(turn)!.write('Later text.')).toEqual({ status: 'closed' })
  else
    expect(await command({ ...producer, type: 'text', value: 'Later text.' })).toEqual({ status: 'closed' })
  expect(await voice.finishResponse(turn)).toBe('finished')
  expect(voice.activeTurns).toEqual([])
  expect(cancelChat).not.toHaveBeenCalled()
  await expect(generation.done).resolves.toEqual({ type: 'completed' })
})

// Several speech inputs can end before the first reply starts. Each input starts its own turn.
// The reply to an older input kept speaking when a newer reply started, so the two replies played at once.
it('stops an older reply of the session when a newer turn starts, and keeps replies of other sessions', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  const container = document.createElement('div')
  app.mount(container)
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  useSpeechStore(pinia).enabled = true
  const chat = useChatStore(pinia)
  const cancelChat = vi.spyOn(chat, 'cancelTurn').mockResolvedValue(undefined)
  // The test has no chat session to store the interruption in.
  const recordInterruption = vi.spyOn(chat, 'receiveInterruption').mockResolvedValue({ status: 'acknowledged' })
  const output: SpeechOutput = {
    playback: new Playback({ nowMs: () => 0, play: () => ({ done: new Promise<{ throughMs: number }>(() => {}), stop: async () => ({ throughMs: 0 }) }) }),
    stream: async () => new ReadableStream({ start(controller) {
      controller.enqueue({ audio: new Blob(['speech']), text: 'Hello.' })
    } }),
  }
  cleanups.push(voice.connectOutput(() => output))

  const older = { sessionId: 'alice', turnId: 'older' }
  const otherSession = { sessionId: 'bob', turnId: 'other' }
  const newer = { sessionId: 'alice', turnId: 'newer' }
  voice.startResponse(older)
  voice.startResponse(otherSession)
  await voice.getSpeech(older)!.write('First answer.')

  voice.startResponse(newer)

  await expect.poll(() => voice.activeTurns).toEqual([otherSession, newer])
  expect(cancelChat).toHaveBeenCalledWith(older)
  expect(recordInterruption).toHaveBeenCalledWith(expect.objectContaining({ turn: older, cause: 'newer-turn' }))
  expect(cancelChat).not.toHaveBeenCalledWith(otherSession)
  expect(cancelChat).not.toHaveBeenCalledWith(newer)
})

// A notice of finished background work starts a reply in the owner's conversation. It does not answer the owner,
// so it must not cut off the reply that the owner hears. The next message of the owner still stops both.
it('plays a notice reply after the older reply of the session, and a newer turn stops both', async () => {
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

  useSpeechStore(pinia).enabled = true
  const chat = useChatStore(pinia)
  const cancelChat = vi.spyOn(chat, 'cancelTurn').mockResolvedValue(undefined)
  // The test has no chat session to store the interruption in.
  const recordInterruption = vi.spyOn(chat, 'receiveInterruption').mockResolvedValue({ status: 'acknowledged' })
  const played: string[] = []
  const playback = new Playback({ nowMs: () => 0, play: (clip) => {
    void (clip.audio as Blob).text().then(text => played.push(text))
    return { done: new Promise<{ throughMs: number }>(() => {}), stop: async () => ({ throughMs: 0 }) }
  } })
  // Each reply plays one clip named after its turn.
  cleanups.push(voice.connectOutput(turn => ({
    playback,
    stream: async () => new ReadableStream<SpeechAudio>({ start(controller) {
      controller.enqueue({ audio: new Blob([turn.turnId]), text: turn.turnId })
    } }),
  })))

  const answer = { sessionId: 'alice', turnId: 'answer' }
  const notice = { sessionId: 'alice', turnId: 'notice' }
  const newer = { sessionId: 'alice', turnId: 'newer' }
  voice.startResponse(answer)
  await voice.getSpeech(answer)!.write('First answer.')
  await expect.poll(() => played).toEqual(['answer'])

  voice.startResponse(notice, { notice: true })
  await voice.getSpeech(notice)!.write('Your task finished.')
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(voice.activeTurns).toEqual([answer, notice])
  expect(played).toEqual(['answer'])
  expect(cancelChat).not.toHaveBeenCalled()
  expect(recordInterruption).not.toHaveBeenCalled()

  voice.startResponse(newer)

  await expect.poll(() => voice.activeTurns).toEqual([newer])
  expect(cancelChat).toHaveBeenCalledWith(answer)
  expect(cancelChat).toHaveBeenCalledWith(notice)
  expect(cancelChat).not.toHaveBeenCalledWith(newer)
})

// A level meter in a menu asks for the level when a hover opens the menu. Users saw the system microphone indicator
// turn on although microphone input was off, because the host opened the microphone for the meter.
it('publishes a requested level only while microphone input holds the microphone open', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })
  const output: SpeechOutput = {
    playback: new Playback({ nowMs: () => 0, play: () => ({ done: new Promise<{ throughMs: number }>(() => {}), stop: async () => ({ throughMs: 0 }) }) }),
    stream: async () => new ReadableStream(),
  }
  cleanups.push(voice.connectOutput(() => output))
  devices.initialize()
  // The device list decides which device the system default opens. A later list change replaces the input.
  expect(await devices.askPermission()).toBe(true)
  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  await expect.poll(() => devices.stream).toBeUndefined()
  const context = getSpeechBusContext()
  const levels: number[] = []
  cleanups.push(context.on(voiceInputLevel, ({ body }) => body && levels.push(body.level)))
  const openMicrophone = vi.spyOn(navigator.mediaDevices, 'getUserMedia')

  context.emit(voiceLevelMonitor, { until: Date.now() + 5000 })
  await new Promise(resolve => setTimeout(resolve, 200))

  expect(openMicrophone).not.toHaveBeenCalled()
  expect(levels).toEqual([])

  devices.enabled = true
  context.emit(voiceLevelMonitor, { until: Date.now() + 10_000 })

  // The first level waits for the device and the capture worklet, which is slow while other test files run.
  await expect.poll(() => levels.length, { timeout: 10_000 }).toBeGreaterThan(0)
  expect(openMicrophone).toHaveBeenCalledOnce()
  const track = devices.stream!.getAudioTracks()[0]

  // The menu still asks for the level. Turning microphone input off must close the microphone anyway.
  devices.enabled = false

  await expect.poll(() => track.readyState).toBe('ended')
})

it('updates the speaking meter from playback with no avatar renderer mounted', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  app.mount(document.createElement('div'))
  const { audioContext } = useAudioContext(pinia)
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
    void audioContext.close()
  })

  await audioContext.resume()
  const mute = audioContext.createGain()
  mute.gain.value = 0
  mute.connect(audioContext.destination)
  const playback = new Playback(new BrowserPlayback(audioContext, { destination: mute }))
  const { sampleRate } = audioContext
  const samples = Float32Array.from({ length: 2 * sampleRate }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 600 * i / sampleRate))
  const audio = new Blob([toWav(samples.buffer, sampleRate)], { type: 'audio/wav' })
  const speaking = useSpeakingStore(pinia)
  const idleOpacity = speaking.nowSpeakingAvatarBorderOpacity
  cleanups.push(voice.connectOutput(() => ({
    playback,
    synthesize: async () => audio,
    onPlaybackStart() {
      speaking.nowSpeaking = true
    },
    onPlaybackEnd() {
      speaking.nowSpeaking = false
    },
  }), playback))
  useSpeechStore(pinia).enabled = true

  const turn = { sessionId: 'alice', turnId: 'speech-output-meter' }
  voice.startResponse(turn)
  await voice.getSpeech(turn)!.write('Hello.')
  const finished = voice.finishResponse(turn)

  await expect.poll(() => speaking.mouthOpenSize, { timeout: 5000 }).toBeGreaterThan(0)
  expect(speaking.mouthOpenSize).toBeLessThanOrEqual(1)
  expect(speaking.nowSpeakingAvatarBorderOpacity).toBeGreaterThan(idleOpacity)
  await finished
  await expect.poll(() => speaking.mouthOpenSize).toBe(0)
  expect(speaking.nowSpeakingAvatarBorderOpacity).toBe(idleOpacity)
}, 15_000)
