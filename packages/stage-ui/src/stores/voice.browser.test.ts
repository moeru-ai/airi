import type { SpeechAudio, SpeechOutput, StreamingTranscriber } from '@proj-airi/core-agent'
import type { PcmBlock } from '@proj-airi/pipelines-audio'

import type { VoiceHostSnapshot } from '../services/speech/bus'

import { defineInvoke } from '@moeru/eventa'
import { BrowserPlayback } from '@proj-airi/audio/browser'
import { toWav } from '@proj-airi/audio/encoding'
import { AudioInput, Playback } from '@proj-airi/pipelines-audio'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick, watch } from 'vue'
import { createI18n } from 'vue-i18n'

import { useVoiceListening } from '../composables/voice-input-mode'
import { getSpeechBusContext, voiceGenerationEnded, voiceInputCommand, voiceInputLevel, voiceLevelMonitor, voicePaymentRequired, voiceSnapshotChanged, voiceSpeechCommand } from '../services/speech/bus'
import { useLlmStreamingControlStore } from './ai/chat-llm/streaming-control'
import { useAudioContext, useSpeakingStore } from './audio'
import { useChatStore } from './chat'
import { useHearingStore } from './modules/hearing'
import { useSpeechStore } from './modules/speech'
import { useSettingsAudioDevice } from './settings/audio-device'
import { useVoiceStore } from './voice'

// SileroVad is a model runtime that spawns a Worker and loads @huggingface/transformers.
vi.mock('../workers/vad/silero-vad', () => ({
  SileroVad: class {
    async score() { return 0 }
    async close() {}
  },
}))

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

// https://github.com/moeru-ai/airi/issues/2655
// ROOT CAUSE:
//
// HTTP 402 payment errors only updated `voice.error`, leaving continuous
// listening, active voice calls, and queued automatic turns running.
//
// We fixed this by pausing listening and calls on HTTP 402, discarding pending
// automatic submissions, and showing one notice until the user resumes.
function createMockTranscriber(text: string, gate?: Promise<void>): StreamingTranscriber {
  return {
    transcribe: ({ audio, signal }) => new ReadableStream({
      async start(controller) {
        const reader = audio.getReader()
        let sentUpdate = false
        try {
          while (true) {
            const { done } = await reader.read()
            if (!sentUpdate) {
              sentUpdate = true
              controller.enqueue({
                type: 'update',
                revision: 1,
                segments: [{ id: 'seg-1', revision: 1, text, tokens: [{ text, start: 0, end: text.length }], final: true }],
              })
            }
            if (done)
              break
          }
          if (gate)
            await gate
          if (signal.aborted)
            return
          controller.enqueue({ type: 'complete', revision: 1 })
          controller.close()
        }
        finally {
          reader.releaseLock()
        }
      },
    }),
  }
}

function createLiveAudioInput() {
  let connectionId = 0
  return new AudioInput({
    live: true,
    open: () => {
      const sourceId = `mic-${++connectionId}`
      let frame = 0
      let timer: ReturnType<typeof setInterval> | undefined
      const pushBlock = (controller: ReadableStreamDefaultController<PcmBlock>) => {
        const startFrame = frame
        frame += 4
        controller.enqueue({ range: { sourceId, startFrame, endFrame: frame }, sampleRate: 1000, channels: [new Float32Array(4)] })
      }
      return new ReadableStream<PcmBlock>({
        start(controller) {
          pushBlock(controller)
          timer = setInterval(pushBlock, 15, controller)
        },
        cancel() {
          clearInterval(timer)
        },
      })
    },
  })
}

it('pauses continuous voice input and voice calls after an HTTP 402 payment failure (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  // Wait for the browser device list to settle so `devices.input` does not replace our synthetic audio input mid-test.
  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())

  vi.spyOn(hearing, 'createTranscriber').mockImplementation(() => createMockTranscriber('Background movie dialogue'))
  const submit = vi.spyOn(useChatStore(pinia), 'submit').mockRejectedValue(
    new Error('Voice input failed to send to chat: Remote sent 402 response: {"error":"PAYMENT_REQUIRED","message":"Insufficient flux"}'),
  )

  const errors: string[] = []
  const stopErrors = watch(() => voice.error, (message) => {
    if (message)
      errors.push(message)
  })
  cleanups.push(stopErrors)

  voice.startCall()
  expect(voice.callActive).toBe(true)

  const firstAttempt = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => firstAttempt.input?.transcript.raw.text).toBe('Background movie dialogue')
  await firstAttempt.end()
  expect((await firstAttempt.done).status).toBe('failed')

  await expect.poll(() => devices.enabled).toBe(false)
  expect(hearing.enabled).toBe(true)
  expect(voice.callActive).toBe(false)
  expect(voice.paymentPaused).toBe(true)
  expect(voice.drafts).toEqual([])
  expect(voice.error).toBe(pauseNotice)
  expect(errors).toEqual([pauseNotice])
  expect(submit).toHaveBeenCalledOnce()

  // While paused, speech does not auto-send or emit another pause notice.
  const secondAttempt = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => secondAttempt.input?.transcript.raw.text).toBe('Background movie dialogue')
  await secondAttempt.end()
  expect((await secondAttempt.done).status).toBe('drafted')
  expect(devices.enabled).toBe(false)
  expect(submit).toHaveBeenCalledOnce()
  expect(errors).toEqual([pauseNotice])

  // Turning listening back on clears the pause notice and restores automatic sends.
  devices.enabled = true
  expect(voice.paymentPaused).toBe(false)
  expect(voice.error).toBeUndefined()
  submit.mockRejectedValueOnce(new Error('Temporary upstream timeout'))
  const resumedAttempt = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => resumedAttempt.input?.transcript.raw.text).toBe('Background movie dialogue')
  await resumedAttempt.end()
  expect((await resumedAttempt.done).status).toBe('failed')
  // Ordinary non-402 errors leave listening enabled.
  expect(devices.enabled).toBe(true)
  expect(voice.paymentPaused).toBe(false)
  expect(voice.error).toBe('Temporary upstream timeout')
})

it('cancels pending automatic voice turns and emits one pause notice on async HTTP 402 (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  // Wait for the browser device list to settle so `devices.input` does not replace our synthetic audio input mid-test.
  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementation(() => createMockTranscriber('Movie line'))

  const chat = useChatStore(pinia)
  vi.spyOn(chat, 'submit').mockImplementation(async payload => ({ sessionId: payload.sessionId, messageId: payload.messageId }))
  const cancelTurn = vi.spyOn(chat, 'cancelTurn').mockResolvedValue(undefined)
  voice.startCall()

  const errors: string[] = []
  const stopErrors = watch(() => voice.error, (message) => {
    if (message)
      errors.push(message)
  })
  cleanups.push(stopErrors)

  const attempt1 = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => attempt1.input?.transcript.raw.text).toBe('Movie line')
  await attempt1.end()
  expect((await attempt1.done).status).toBe('committed')

  const attempt2 = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => attempt2.input?.transcript.raw.text).toBe('Movie line')
  await attempt2.end()
  expect((await attempt2.done).status).toBe('committed')

  const attempt3 = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => attempt3.input?.transcript.raw.text).toBe('Movie line')

  const context = getSpeechBusContext()
  context.emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt1.id })
  context.emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt2.id })

  await expect.poll(() => devices.enabled).toBe(false)
  expect(voice.callActive).toBe(false)
  expect(voice.paymentPaused).toBe(true)
  expect(cancelTurn).toHaveBeenCalledWith({ sessionId: 'alice', turnId: attempt2.id }, { silent: true })
  expect(cancelTurn).not.toHaveBeenCalledWith({ sessionId: 'alice', turnId: attempt1.id }, expect.anything())
  expect((await attempt3.done).status).toBe('cancelled')
  expect(voice.error).toBe(pauseNotice)
  expect(errors).toEqual([pauseNotice])
})

it('pauses continuous listening when an earlier finalizing input fails with HTTP 402 after a newer input starts (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'always-on'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementation(() => createMockTranscriber('Movie line'))

  const firstSubmit = Promise.withResolvers<{ sessionId: string, messageId: string }>()
  vi.spyOn(useChatStore(pinia), 'submit').mockReturnValueOnce(firstSubmit.promise)

  const attempt1 = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => attempt1.input?.transcript.raw.text).toBe('Movie line')
  const attempt1End = attempt1.end()

  // A newer input starts while attempt1 is still finalizing its submission.
  const attempt2 = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => attempt2.input?.transcript.raw.text).toBe('Movie line')

  firstSubmit.reject(new Error('Remote sent 402 response: {"error":"PAYMENT_REQUIRED","message":"Insufficient flux"}'))
  expect((await attempt1End).status).toBe('failed')

  await expect.poll(() => devices.enabled).toBe(false)
  expect(voice.paymentPaused).toBe(true)
  expect((await attempt2.done).status).toBe('cancelled')
  expect(voice.error).toBe(pauseNotice)
})

it('leaves push-to-talk enabled when a manual transcription hits HTTP 402 outside a call (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = false
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementationOnce(() => ({
    transcribe: () => new ReadableStream({
      start(controller) {
        controller.error(new Error('Remote sent 402 response: {"error":"PAYMENT_REQUIRED","message":"Insufficient flux"}'))
      },
    }),
  })).mockImplementation(() => createMockTranscriber('Manual dictation'))

  const manual = voice.beginManual('alice')
  expect(manual).toBeDefined()
  expect((await manual!.done).status).toBe('failed')

  expect(devices.enabled).toBe(true)
  expect(voice.paymentPaused).toBe(false)
  expect(voice.error).not.toBe(pauseNotice)

  // Subsequent Push to Talk presses stay enabled.
  const nextManual = voice.beginManual('alice')
  expect(nextManual).toBeDefined()
  await expect.poll(() => nextManual!.input?.transcript.raw.text).toBe('Manual dictation')
  await nextManual!.end()
  expect((await nextManual!.done).status).toBe('drafted')
})

it('cancels control-originated auto-sent attempts before queued cancellation can overwrite the pause notice (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementation(() => createMockTranscriber('Push to talk line'))

  const chat = useChatStore(pinia)
  const queuedSubmit = Promise.withResolvers<{ sessionId: string, messageId: string }>()
  vi.spyOn(chat, 'submit')
    .mockImplementationOnce(async payload => ({ sessionId: payload.sessionId, messageId: payload.messageId }))
    .mockReturnValueOnce(queuedSubmit.promise)
  const cancelTurn = vi.spyOn(chat, 'cancelTurn').mockImplementation(async () => {
    queuedSubmit.reject(new Error('Chat turn was cancelled before it started'))
  })

  const errors: string[] = []
  const stopErrors = watch(() => voice.error, (message) => {
    if (message)
      errors.push(message)
  })
  cleanups.push(stopErrors)

  const attempt1 = voice.beginManual('alice')!
  await expect.poll(() => attempt1.input?.transcript.raw.text).toBe('Push to talk line')
  await attempt1.end()
  expect((await attempt1.done).status).toBe('committed')

  const attempt2 = voice.beginManual('alice')!
  await expect.poll(() => attempt2.input?.transcript.raw.text).toBe('Push to talk line')
  const attempt2Done = attempt2.end()
  await expect.poll(() => vi.mocked(chat.submit).mock.calls.length).toBe(2)

  getSpeechBusContext().emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt1.id })

  expect((await attempt2Done).status).toBe('cancelled')
  expect(cancelTurn).toHaveBeenCalledWith({ sessionId: 'alice', turnId: attempt2.id }, { silent: true })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(voice.paymentPaused).toBe(true)
  expect(voice.error).toBe(pauseNotice)
  expect(errors).toEqual([pauseNotice])
})

it('releases pending automatic turn tracking on non-402 pre-acceptance failures (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber')
    .mockImplementationOnce(() => createMockTranscriber('Will fail before acceptance'))
    .mockImplementationOnce(() => ({
      transcribe: () => new ReadableStream({
        start(controller) {
          controller.error(new Error('Remote sent 402 response: {"error":"PAYMENT_REQUIRED"}'))
        },
      }),
    }))

  const chat = useChatStore(pinia)
  vi.spyOn(chat, 'submit').mockRejectedValueOnce(new Error('Archived session'))

  const failedAuto = voice.beginManual('alice')!
  await expect.poll(() => failedAuto.input?.transcript.raw.text).toBe('Will fail before acceptance')
  expect((await failedAuto.end()).status).toBe('failed')

  // Switch to manual draft dictation. The earlier failed auto-send must not leak and trigger a false pause.
  hearing.autoSendEnabled = false
  const manual = voice.beginManual('alice')!
  expect((await manual.done).status).toBe('failed')

  expect(voice.paymentPaused).toBe(false)
  expect(voice.error).not.toBe(pauseNotice)
})

it('clears payment pause on unmuting devices.off or switching into continuous listening (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  devices.off = false
  hearing.enabled = true
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementation(() => createMockTranscriber('Hello'))
  const chat = useChatStore(pinia)
  vi.spyOn(chat, 'submit').mockResolvedValue({ sessionId: 'alice', messageId: 'turn-1' })

  const attempt = voice.beginManual('alice')!
  await expect.poll(() => attempt.input?.transcript.raw.text).toBe('Hello')
  await attempt.end()

  getSpeechBusContext().emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt.id })
  expect(voice.paymentPaused).toBe(true)

  // Resuming by toggling the global microphone off switch back on clears the pause.
  devices.off = true
  devices.off = false
  expect(voice.paymentPaused).toBe(false)

  // Pausing again and resuming via startListening (for example switching to always-on) also clears the pause.
  const attempt2 = voice.beginManual('alice')!
  await expect.poll(() => attempt2.input?.transcript.raw.text).toBe('Hello')
  await attempt2.end()
  getSpeechBusContext().emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt2.id })
  expect(voice.paymentPaused).toBe(true)

  hearing.inputMode = 'always-on'
  voice.startListening({ detectWakeWord: async () => undefined })
  expect(voice.paymentPaused).toBe(false)
  await voice.stopListening()
})

it('does not pause on manual dictation HTTP 402 on mobile when continuous listening is disallowed (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.continuousAllowed = false
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'always-on'
  hearing.autoSendEnabled = false
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementationOnce(() => ({
    transcribe: () => new ReadableStream({
      start(controller) {
        controller.error(new Error('Remote sent 402 response: {"error":"PAYMENT_REQUIRED"}'))
      },
    }),
  }))

  const manual = voice.beginManual('alice')!
  expect((await manual.done).status).toBe('failed')

  expect(devices.heldOpen).toBe(false)
  expect(devices.enabled).toBe(true)
  expect(voice.paymentPaused).toBe(false)
  expect(voice.error).not.toBe(pauseNotice)
})

it('rotates automaticSessionId for later turns even when an earlier HTTP 402 did not enter paymentPaused (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())
  vi.spyOn(hearing, 'createTranscriber').mockImplementation(() => createMockTranscriber('One line'))

  const chat = useChatStore(pinia)
  const submittedSessions: Array<string | undefined> = []
  vi.spyOn(chat, 'submit').mockImplementation(async (payload) => {
    submittedSessions.push(payload.automaticSessionId)
    return { sessionId: payload.sessionId, messageId: payload.messageId }
  })

  // Turn 1 settles via voiceGenerationEnded before voicePaymentRequired arrives, so paymentPaused stays false.
  const attempt1 = voice.beginManual('alice')!
  await expect.poll(() => attempt1.input?.transcript.raw.text).toBe('One line')
  await attempt1.end()

  const bus = getSpeechBusContext()
  bus.emit(voiceGenerationEnded, { sessionId: 'alice', turnId: attempt1.id, status: 'failed' })
  bus.emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt1.id })
  expect(voice.paymentPaused).toBe(false)

  // A subsequent PTT press after topping up must use a fresh epoch ID rather than the poisoned one.
  const attempt2 = voice.beginManual('alice')!
  await expect.poll(() => attempt2.input?.transcript.raw.text).toBe('One line')
  await attempt2.end()

  // Starting a fresh voice call also rotates the epoch ID even if the prior 402 arrived after hang-up.
  voice.startCall()
  const attempt3 = voice.beginInput({ sessionId: 'alice', interruptTurns: [], start: { kind: 'after-silence' } })
  await expect.poll(() => attempt3.input?.transcript.raw.text).toBe('One line')
  await attempt3.end()
  voice.endCall()

  expect(submittedSessions).toHaveLength(3)
  expect(submittedSessions[0]).toBeTruthy()
  expect(submittedSessions[1]).toBeTruthy()
  expect(submittedSessions[2]).toBeTruthy()
  expect(submittedSessions[1]).not.toBe(submittedSessions[0])
  expect(submittedSessions[2]).not.toBe(submittedSessions[1])

  // A delayed voicePaymentRequired event carrying an older epoch ID must not pause the new call.
  voice.startCall()
  bus.emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt1.id, automaticSessionId: submittedSessions[0] })
  expect(voice.callActive).toBe(true)
  expect(voice.paymentPaused).toBe(false)
  voice.endCall()
})

it('cancels pre-submission finalizing push-to-talk auto-sends on HTTP 402 while keeping manual dictation intact (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    return () => null
  } }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())

  const autoPending = Promise.withResolvers<void>()
  const manualPending = Promise.withResolvers<void>()
  vi.spyOn(hearing, 'createTranscriber')
    .mockImplementationOnce(() => createMockTranscriber('First auto line'))
    .mockImplementationOnce(() => createMockTranscriber('Old pre-submission auto line', autoPending.promise))
    .mockImplementationOnce(() => createMockTranscriber('Resumed auto line'))
    .mockImplementationOnce(() => createMockTranscriber('Manual draft dictation', manualPending.promise))

  const chat = useChatStore(pinia)
  const submittedTexts: string[] = []
  vi.spyOn(chat, 'submit').mockImplementation(async (payload) => {
    submittedTexts.push(payload.text)
    return { sessionId: payload.sessionId, messageId: payload.messageId }
  })

  // Turn 1 commits and awaits generation while attempt2 is released and still transcribing before acceptSpeech().
  const attempt1 = voice.beginManual('alice')!
  await expect.poll(() => attempt1.input?.transcript.raw.text).toBe('First auto line')
  await attempt1.end()

  const attempt2 = voice.beginManual('alice')!
  await expect.poll(() => attempt2.input?.transcript.raw.text).toBe('Old pre-submission auto line')
  const attempt2Done = attempt2.end()
  await expect.poll(() => attempt2.state.phase).toBe('finalizing')
  expect(voice.controller.activeInput).toBeUndefined()

  getSpeechBusContext().emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt1.id })

  expect(voice.paymentPaused).toBe(true)
  expect((await attempt2Done).status).toBe('cancelled')

  // Resuming and resolving the old transcriber never submits attempt2 under the new epoch.
  const attempt3 = voice.beginManual('alice')!
  await expect.poll(() => attempt3.input?.transcript.raw.text).toBe('Resumed auto line')
  autoPending.resolve()
  await attempt3.end()
  expect(submittedTexts).toEqual(['First auto line', 'Resumed auto line'])

  // A manual-only dictation (autoSendEnabled = false) finalizing when a prior auto turn hits 402 stays intact.
  hearing.autoSendEnabled = false
  const manualAttempt = voice.beginManual('alice')!
  await expect.poll(() => manualAttempt.input?.transcript.raw.text).toBe('Manual draft dictation')
  const manualDone = manualAttempt.end()
  await expect.poll(() => manualAttempt.state.phase).toBe('finalizing')

  getSpeechBusContext().emit(voicePaymentRequired, { sessionId: 'alice', turnId: attempt3.id })

  manualPending.resolve()
  expect((await manualDone).status).toBe('drafted')
  expect(voice.drafts.map(draft => draft.text)).toEqual(['Manual draft dictation'])
})

it('preserves capturing composer and manual-only dictations with their presentation during HTTP 402 pauses (Issue #2655)', async () => {
  const pinia = createPinia()
  let voice!: ReturnType<typeof useVoiceStore>
  let hearing!: ReturnType<typeof useHearingStore>
  let devices!: ReturnType<typeof useSettingsAudioDevice>
  const pauseNotice = 'Voice input paused because the provider requires payment. Turn listening back on to resume.'
  const app = createApp({ setup() {
    voice = useVoiceStore()
    hearing = useHearingStore()
    devices = useSettingsAudioDevice()
    useVoiceListening()
    return () => null
  } }).use(pinia).use(createI18n({
    legacy: false,
    locale: 'en',
    messages: { en: { stage: { chat: { 'voice-composer': { 'payment-paused': pauseNotice } } } } },
    missingWarn: false,
    fallbackWarn: false,
  }))
  app.mount(document.createElement('div'))
  cleanups.push(() => {
    app.unmount()
    disposePinia(pinia)
  })

  await expect.poll(() => devices.selectedAudioInput).not.toBe('')
  devices.enabled = true
  hearing.enabled = true
  hearing.inputMode = 'always-on'
  hearing.autoSendEnabled = true
  hearing.rephraseEnabled = false
  hearing.endJudgeEnabled = false
  voice.controller.replaceAudio(createLiveAudioInput())

  let latestSnapshot: VoiceHostSnapshot | undefined
  const bus = getSpeechBusContext()
  const stopSnapshot = bus.on(voiceSnapshotChanged, ({ body }) => {
    if (body)
      latestSnapshot = body
  })
  const detachOutput = voice.connectOutput(() => ({
    playback: new Playback({
      nowMs: () => 0,
      play: () => ({
        done: Promise.resolve({ throughMs: 0 }),
        stop: async () => ({ throughMs: 0 }),
      }),
    }),
    synthesize: async () => new Blob([]),
  }))
  cleanups.push(() => {
    stopSnapshot()
    detachOutput()
  })

  const sendInputCommand = defineInvoke(bus, voiceInputCommand)
  vi.spyOn(hearing, 'createTranscriber')
    .mockImplementationOnce(() => createMockTranscriber('Composer note during 402'))
    .mockImplementationOnce(() => createMockTranscriber('Composer note during call 402'))
    .mockImplementationOnce(() => createMockTranscriber('Prior auto line'))
    .mockImplementationOnce(() => createMockTranscriber('Capturing manual push-to-talk'))

  const chat = useChatStore(pinia)
  vi.spyOn(chat, 'submit').mockImplementation(async payload => ({ sessionId: payload.sessionId, messageId: payload.messageId }))

  // 1. Composer dictation capturing while continuous listening pauses on an automatic turn 402 in another chat.
  await nextTick()
  expect(await sendInputCommand({ type: 'begin', requestId: 'composer-req-1', sessionId: 'chat-b', target: 'composer' })).toEqual({ status: 'accepted' })
  await expect.poll(() => voice.controller.activeInput?.state.phase).toBe('capturing')

  bus.emit(voicePaymentRequired, { sessionId: 'chat-a', turnId: 'auto-turn-1' })
  await nextTick()

  expect(voice.paymentPaused).toBe(true)
  expect(devices.enabled).toBe(false)
  expect(voice.controller.activeInput?.state.phase).toBe('capturing')
  expect(latestSnapshot?.input).toMatchObject({ requestId: 'composer-req-1', sessionId: 'chat-b', phase: 'capturing' })
  expect(latestSnapshot?.error).toBe(pauseNotice)
  expect(await sendInputCommand({ type: 'end', requestId: 'composer-req-1' })).toEqual({ status: 'accepted', text: 'Composer note during 402' })

  // 2. Composer dictation capturing while an active voice call pauses on HTTP 402.
  voice.startCall()
  await nextTick()
  expect(await sendInputCommand({ type: 'begin', requestId: 'composer-req-2', sessionId: 'chat-b', target: 'composer' })).toEqual({ status: 'accepted' })
  await expect.poll(() => voice.controller.activeInput?.state.phase).toBe('capturing')

  bus.emit(voicePaymentRequired, { sessionId: 'chat-a', turnId: 'call-turn-1' })
  await nextTick()

  expect(voice.callActive).toBe(false)
  expect(voice.paymentPaused).toBe(true)
  expect(voice.controller.activeInput?.state.phase).toBe('capturing')
  expect(latestSnapshot?.input).toMatchObject({ requestId: 'composer-req-2', sessionId: 'chat-b', phase: 'capturing' })
  expect(await sendInputCommand({ type: 'end', requestId: 'composer-req-2' })).toEqual({ status: 'accepted', text: 'Composer note during call 402' })

  // 3. Manual-only Push to Talk capturing outside a call when an earlier auto turn hits HTTP 402.
  hearing.inputMode = 'push-to-talk'
  hearing.autoSendEnabled = true
  devices.enabled = true
  await nextTick()
  const priorAuto = voice.beginManual('chat-a')!
  await expect.poll(() => priorAuto.input?.transcript.raw.text).toBe('Prior auto line')
  await priorAuto.end()

  hearing.autoSendEnabled = false
  expect(await sendInputCommand({ type: 'begin', requestId: 'manual-ptt-req', sessionId: 'chat-b' })).toEqual({ status: 'accepted' })
  const capturingManual = voice.controller.activeInput!
  await expect.poll(() => capturingManual.state.phase).toBe('capturing')

  bus.emit(voicePaymentRequired, { sessionId: 'chat-a', turnId: priorAuto.id })
  await nextTick()

  expect(voice.paymentPaused).toBe(true)
  expect(voice.controller.activeInput).toBe(capturingManual)
  expect(capturingManual.state.phase).toBe('capturing')
  expect(latestSnapshot?.input).toMatchObject({ requestId: 'manual-ptt-req', sessionId: 'chat-b', phase: 'capturing' })

  const manualDone = capturingManual.done
  expect(await sendInputCommand({ type: 'end', requestId: 'manual-ptt-req' })).toEqual({ status: 'accepted' })
  expect((await manualDone).status).toBe('drafted')
  expect(voice.drafts.map(draft => draft.text)).toEqual(['Capturing manual push-to-talk'])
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
