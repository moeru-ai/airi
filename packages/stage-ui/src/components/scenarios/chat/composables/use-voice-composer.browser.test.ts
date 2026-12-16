import type { VoiceHostSnapshot, VoiceMessageCommand } from '../../../../services/speech/bus'

import { defineInvokeHandler } from '@moeru/eventa'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createI18n } from 'vue-i18n'

import { trackPendingActions } from '../../../../libs/pinia/pending-actions'
import {
  getSpeechBusContext,
  voiceMessageCommand,
  voiceMessagesChanged,
  voiceRequestSnapshot,
  voiceSnapshotChanged,
} from '../../../../services/speech/bus'
import { useVoiceComposer } from './use-voice-composer'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
  localStorage.clear()
})

function mountComposer(options: {
  captures?: boolean
  liveTranscript?: string
  finalTranscript?: string
  transcribeError?: Error
  transcribeAfter?: Promise<void>
} = {}) {
  localStorage.setItem('settings/hearing/active-provider', 'browser-web-speech-api')
  const commands: VoiceMessageCommand[] = []
  const transcripts: string[] = []
  const errors: string[] = []
  const sent: boolean[] = []

  const context = getSpeechBusContext()
  const connected: VoiceHostSnapshot = { connected: true, drafts: [] }
  cleanups.push(context.on(voiceRequestSnapshot, () => context.emit(voiceSnapshotChanged, connected)))
  cleanups.push(defineInvokeHandler(context, voiceMessageCommand, async (command) => {
    commands.push(command)
    if (command.type === 'record') {
      context.emit(voiceMessagesChanged, [{
        id: command.id,
        sessionId: command.sessionId,
        phase: options.captures === false ? 'pending' : 'capturing',
        ...(options.liveTranscript ? { transcript: options.liveTranscript } : {}),
      }])
    }
    if (command.type === 'finish' || command.type === 'discard')
      context.emit(voiceMessagesChanged, [])
    if (command.type === 'transcribe') {
      await options.transcribeAfter
      context.emit(voiceMessagesChanged, [])
      if (options.transcribeError)
        throw options.transcribeError
      return { status: 'accepted', text: options.finalTranscript }
    }
    return { status: 'accepted' }
  }))

  const pinia = createPinia()
  const pendingCommands = trackPendingActions(pinia, storeId => storeId === 'voice-controls')
  let composer!: ReturnType<typeof useVoiceComposer>
  const app = createApp({
    setup() {
      composer = useVoiceComposer({
        sessionId: () => 'alice',
        onTranscript: text => transcripts.push(text),
        onSent: () => { sent.push(true) },
        onError: message => errors.push(message),
      })
      return () => null
    },
  }).use(pinia).use(createI18n({ legacy: false, locale: 'en', messages: { en: {} }, missingWarn: false, fallbackWarn: false }))
  app.mount(document.createElement('div'))
  cleanups.push(async () => {
    app.unmount()
    await expect.poll(pendingCommands).toBe(0)
    disposePinia(pinia)
  })

  return {
    composer,
    commands,
    transcripts,
    errors,
    sent,
    emitMessages: (messages: Array<{ id: string, sessionId: string, phase: 'pending' | 'capturing' | 'finalizing' | 'ready' | 'sending' | 'transcribing', transcript?: string }>) => {
      context.emit(voiceMessagesChanged, messages)
    },
  }
}

describe('useVoiceComposer', () => {
  it('starts an audio recording, finishes with send=true, and reports onSent', async () => {
    const { composer, commands, sent } = mountComposer()

    await composer.start('audio')
    await expect.poll(() => composer.phase.value).toBe('recording')
    await nextTick()
    expect(commands[0]).toMatchObject({ type: 'record', sessionId: 'alice' })

    const outcome = await composer.finish({ send: true })

    expect(outcome).toBe('finished')
    expect(commands.at(-1)).toMatchObject({ type: 'finish', send: true })
    await expect.poll(() => composer.phase.value).toBe('idle')
    expect(sent).toEqual([true])
  })

  it('discards an active audio recording on cancel without sending', async () => {
    const { composer, commands, sent } = mountComposer()

    await composer.start('audio')
    await expect.poll(() => composer.phase.value).toBe('recording')

    await composer.cancel()

    expect(commands.at(-1)).toMatchObject({ type: 'discard' })
    expect(composer.phase.value).toBe('idle')
    expect(sent).toEqual([])
  })

  it('streams live audio transcript and inserts settled text on finishAsText', async () => {
    const { composer, commands, transcripts, emitMessages, sent } = mountComposer({
      liveTranscript: '帮我看看',
      finalTranscript: '帮我看看这个界面',
    })

    await composer.start('audio')
    await expect.poll(() => composer.transcript.value).toBe('帮我看看')

    const recordId = commands[0]!.id
    emitMessages([{ id: recordId, sessionId: 'alice', phase: 'capturing', transcript: '帮我看看这个' }])
    await expect.poll(() => composer.transcript.value).toBe('帮我看看这个')

    const outcome = await composer.finishAsText()

    expect(outcome).toBe('inserted')
    expect(commands.at(-1)).toMatchObject({ type: 'transcribe', id: recordId })
    expect(transcripts).toEqual(['帮我看看这个界面'])
    expect(composer.phase.value).toBe('idle')
    expect(sent).toEqual([])
  })

  it('returns empty when finishAsText settles without recognized text', async () => {
    const { composer, transcripts } = mountComposer({ finalTranscript: '' })

    await composer.start('audio')
    await expect.poll(() => composer.phase.value).toBe('recording')

    const outcome = await composer.finishAsText()

    expect(outcome).toBe('empty')
    expect(transcripts).toEqual([])
    expect(composer.phase.value).toBe('idle')
  })

  it('cancels instead of transcribing when finishAsText is called before capture starts', async () => {
    const { composer, commands, transcripts } = mountComposer({
      captures: false,
      finalTranscript: 'should not insert',
    })

    await composer.start('audio')
    await expect.poll(() => composer.phase.value).toBe('starting')

    const outcome = await composer.finishAsText()

    expect(outcome).toBe('cancelled')
    expect(commands.at(-1)).toMatchObject({ type: 'discard' })
    expect(transcripts).toEqual([])
  })

  it('discards late text when cancelled while finishAsText is settling', async () => {
    const gate = Promise.withResolvers<void>()
    const { composer, transcripts } = mountComposer({
      finalTranscript: 'late transcript',
      transcribeAfter: gate.promise,
    })

    await composer.start('audio')
    await expect.poll(() => composer.phase.value).toBe('recording')

    const pending = composer.finishAsText()
    await composer.cancel()
    gate.resolve()

    await expect(pending).resolves.toBe('cancelled')
    expect(transcripts).toEqual([])
  })

  it('reports an error and returns failed when finishAsText rejects', async () => {
    const { composer, errors, transcripts } = mountComposer({
      transcribeError: new Error('ASR timeout'),
    })

    await composer.start('audio')
    await expect.poll(() => composer.phase.value).toBe('recording')

    const outcome = await composer.finishAsText()

    expect(outcome).toBe('failed')
    expect(errors).toEqual(['ASR timeout'])
    expect(transcripts).toEqual([])
    expect(composer.phase.value).toBe('idle')
  })
})
