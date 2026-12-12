import type { VoiceHostSnapshot, VoiceInputCommand, VoiceMessageCommand } from '../../../../services/speech/bus'

import { defineInvokeHandler } from '@moeru/eventa'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-vue'
import { userEvent } from 'vitest/browser'
import { defineComponent, h, ref, shallowRef } from 'vue'
import { createI18n } from 'vue-i18n'

import ComposerVoiceInput from './composer-voice-input.vue'

import { trackPendingActions } from '../../../../libs/pinia/pending-actions'
import { getSpeechBusContext, voiceInputCommand, voiceMessageCommand, voiceMessagesChanged, voiceRequestSnapshot, voiceSnapshotChanged } from '../../../../services/speech/bus'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
  localStorage.clear()
})

/** Mounts the microphone in a positioned input surface, against a scripted voice host that dictates `dictation`. */
async function mountInput(options: {
  dictation?: string
  audioTranscript?: string
  liveAudioTranscript?: string
  hidden?: () => boolean
  captures?: boolean
  endAfter?: Promise<void>
  variant?: 'default' | 'mobile-hold'
  minHoldMs?: number
} = {}) {
  // Dictation and walkie-talkie need a transcription provider. Web Speech needs no model.
  localStorage.setItem('settings/hearing/active-provider', 'browser-web-speech-api')
  const commands: Array<VoiceInputCommand | VoiceMessageCommand> = []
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
        ...(options.liveAudioTranscript ? { transcript: options.liveAudioTranscript } : {}),
      }])
    }
    if (command.type === 'finish' || command.type === 'discard')
      context.emit(voiceMessagesChanged, [])
    if (command.type === 'transcribe') {
      await options.endAfter
      context.emit(voiceMessagesChanged, [])
      return { status: 'accepted', text: options.audioTranscript }
    }
    return { status: 'accepted' }
  }))
  cleanups.push(defineInvokeHandler(context, voiceInputCommand, async (command) => {
    commands.push(command)
    if (command.type === 'begin')
      context.emit(voiceSnapshotChanged, { ...connected, input: { requestId: command.requestId, sessionId: command.sessionId, phase: options.captures === false ? 'pending' : 'capturing', text: 'how are', segments: [] } })
    if (command.type === 'cancel')
      context.emit(voiceSnapshotChanged, connected)
    if (command.type === 'end') {
      await options.endAfter
      context.emit(voiceSnapshotChanged, connected)
      return { status: 'accepted', text: options.dictation }
    }
    return { status: 'accepted' }
  }))

  const pinia = createPinia()
  cleanups.push(() => disposePinia(pinia))
  // Unmounting discards an open recording through the host. That command must settle before the store is disposed.
  const pendingCommands = trackPendingActions(pinia, storeId => storeId === 'voice-controls')
  cleanups.push(async () => {
    await expect.poll(pendingCommands).toBe(0)
  })
  const draft = ref('Hello')
  const submitted: unknown[] = []
  const covering: boolean[] = []
  const surface = ref<HTMLElement | null>(null)
  const attachment = document.body.appendChild(document.createElement('div'))
  cleanups.push(() => attachment.remove())
  const component = defineComponent({ setup() {
    // The surface sits beside the microphone, like the text area of a composer.
    return () => h('div', { style: 'display: flex; width: 360px; height: 40px' }, [
      h('div', { 'ref': surface, 'data-testid': 'surface', 'style': 'position: relative; flex: 1' }),
      h(ComposerVoiceInput, {
        'modelValue': draft.value,
        'onUpdate:modelValue': (value: string) => draft.value = value,
        'surface': surface.value,
        'attachmentElement': attachment,
        'sessionId': 'alice',
        'hidden': options.hidden?.() ?? false,
        'variant': options.variant ?? 'default',
        ...(options.minHoldMs !== undefined ? { minHoldMs: options.minHoldMs } : {}),
        'onSubmit': () => submitted.push(true),
        'onActiveChange': (value: boolean) => covering.push(value),
      }),
    ])
  } })
  const screen = await render(component, {
    global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', missingWarn: false, fallbackWarn: false })] },
  })
  cleanups.push(() => screen.unmount())
  return { screen, commands, draft, submitted, covering }
}

describe('composerVoiceInput', () => {
  it('dictates by default, and a second tap puts the text into the composer', async () => {
    const { screen, commands, draft, submitted } = await mountInput({ dictation: 'how are you' })
    const microphone = screen.getByTestId('composer-voice-button')
    await expect.element(microphone).toHaveAttribute('data-mode', 'transcription')
    await expect.element(microphone).toBeEnabled()

    await microphone.click()
    await expect.poll(() => commands[0]).toMatchObject({ type: 'begin', target: 'composer', sessionId: 'alice' })
    await expect.element(screen.getByTestId('composer-voice-recording')).toHaveAttribute('data-phase', 'recording')
    // The live transcript shows on the voice presence card, not in the composer text.
    expect(draft.value).toBe('Hello')

    // The microphone is the red stop button while it records.
    await expect.element(microphone).toHaveAttribute('data-state', 'recording')
    await microphone.click()
    await expect.poll(() => draft.value).toBe('Hello how are you')
    await expect.element(screen.getByTestId('composer-voice-recording')).not.toBeInTheDocument()
    expect(submitted).toEqual([])
  })

  it('asks the host to send the dictated text with Auto send on', async () => {
    localStorage.setItem('settings/hearing/auto-send-enabled', 'true')
    const { screen, draft, submitted } = await mountInput({ dictation: 'how are you' })

    const microphone = screen.getByTestId('composer-voice-button')
    await microphone.click()
    await expect.element(microphone).toHaveAttribute('data-state', 'recording')
    await expect.element(microphone).toBeEnabled()
    await microphone.click()

    await expect.poll(() => submitted.length).toBe(1)
    expect(draft.value).toBe('Hello how are you')
  })

  it('discards the dictation and keeps the composer text on cancel', async () => {
    const { screen, commands, draft } = await mountInput({ dictation: 'how are you' })

    await screen.getByTestId('composer-voice-button').click()
    await expect.element(screen.getByTestId('composer-voice-cancel')).toBeVisible()
    await screen.getByTestId('composer-voice-cancel').click()

    await expect.poll(() => commands.at(-1)).toMatchObject({ type: 'cancel' })
    await expect.element(screen.getByTestId('composer-voice-recording')).not.toBeInTheDocument()
    expect(draft.value).toBe('Hello')
  })

  it('offers the input modes and Auto send in the menu, and remembers the chosen mode', async () => {
    const { screen } = await mountInput()

    await screen.getByTestId('composer-voice-button').click({ button: 'right' })
    await expect.element(screen.getByTestId('composer-voice-auto-send')).toBeVisible()
    await screen.getByTestId('composer-voice-mode-walkie').click()

    await expect.element(screen.getByTestId('composer-voice-button')).toHaveAttribute('data-mode', 'walkie')
    expect(localStorage.getItem('ui/chat/composer-voice-mode')).toBe('walkie')
  })

  it('opens the menu on a long press, and the press does not start a recording', async () => {
    const { screen, commands } = await mountInput()
    const microphone = screen.getByTestId('composer-voice-button')

    await expect.element(microphone).toBeEnabled()

    microphone.element().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }))
    await expect.element(screen.getByTestId('composer-voice-auto-send')).toBeVisible()
    microphone.element().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0 }))

    expect(commands).toEqual([])
  })

  // Space on the focused bar takes the same hold path as a pointer, without pointer capture.
  it('turns the input into a hold-to-talk bar in walkie-talkie mode, and a release inserts the text', async () => {
    localStorage.setItem('ui/chat/composer-voice-mode', 'walkie')
    const { screen, commands, draft, covering } = await mountInput({ dictation: 'how are you' })

    await screen.getByTestId('composer-voice-button').click()
    const hold = screen.getByTestId('composer-voice-hold')
    await expect.element(hold).toBeVisible()
    expect(covering.at(-1)).toBe(true)

    ;(hold.element() as HTMLElement).focus()
    await userEvent.keyboard('{Space>}')
    await expect.poll(() => commands[0]).toMatchObject({ type: 'begin', target: 'composer' })
    await expect.element(hold).toHaveAttribute('data-holding', 'true')
    await userEvent.keyboard('{/Space}')

    await expect.poll(() => draft.value).toBe('Hello how are you')
    // Without Auto send the bar returns to the keyboard, so the text can be edited.
    await expect.element(screen.getByTestId('composer-voice-hold')).not.toBeInTheDocument()
    expect(covering.at(-1)).toBe(false)
  })

  it('returns from walkie-talkie mode to the keyboard', async () => {
    localStorage.setItem('ui/chat/composer-voice-mode', 'walkie')
    const { screen, commands } = await mountInput()

    const microphone = screen.getByTestId('composer-voice-button')
    await microphone.click()
    await expect.element(microphone).toHaveAttribute('data-state', 'walkie')
    // In walkie-talkie mode the microphone is the keyboard button.
    await microphone.click()

    await expect.element(screen.getByTestId('composer-voice-hold')).not.toBeInTheDocument()
    expect(commands.filter(command => command.type === 'begin')).toEqual([])
  })

  it('records a voice message in voice message mode', async () => {
    localStorage.setItem('ui/chat/composer-voice-mode', 'audio')
    const { screen, commands } = await mountInput()

    await screen.getByTestId('composer-voice-button').click()
    await expect.poll(() => commands[0]).toMatchObject({ type: 'record', sessionId: 'alice' })
    await expect.element(screen.getByTestId('composer-voice-recording')).toHaveAttribute('data-phase', 'recording')
  })

  // https://github.com/moeru-ai/airi/pull/3223#discussion_r4410911874
  // A voice call used to unmount the control. Its cleanup cancelled the recording, and a waiting voice message lost
  // the owner of `sendPending`. A hidden control stays mounted and keeps both.
  it('keeps an open recording when the host hides the microphone', async () => {
    localStorage.setItem('ui/chat/composer-voice-mode', 'audio')
    const hidden = shallowRef(false)
    const { screen, commands } = await mountInput({ hidden: () => hidden.value })
    const microphone = screen.getByTestId('composer-voice-button')

    await microphone.click()
    await expect.poll(() => commands[0]).toMatchObject({ type: 'record' })
    hidden.value = true

    await expect.element(microphone).not.toBeVisible()
    await expect.element(screen.getByTestId('composer-voice-recording')).toBeInTheDocument()
    expect(commands.filter(command => command.type === 'discard')).toEqual([])
  })

  // A release before the host captured cancels the input. With Auto send, the old flow then sent the text typed before.
  it('does not send typed text when a walkie-talkie hold ends before capture starts', async () => {
    localStorage.setItem('settings/hearing/auto-send-enabled', 'true')
    localStorage.setItem('ui/chat/composer-voice-mode', 'walkie')
    const { screen, commands, submitted } = await mountInput({ dictation: 'how are you', captures: false })

    await screen.getByTestId('composer-voice-button').click()
    const hold = screen.getByTestId('composer-voice-hold')
    ;(hold.element() as HTMLElement).focus()
    await userEvent.keyboard('{Space>}')
    await expect.poll(() => commands[0]).toMatchObject({ type: 'begin' })
    await userEvent.keyboard('{/Space}')

    await expect.poll(() => commands.at(-1)).toMatchObject({ type: 'cancel' })
    expect(submitted).toEqual([])
  })

  it('discards the transcript when the dictation is cancelled while it finishes', async () => {
    const ended = Promise.withResolvers<void>()
    const { screen, draft } = await mountInput({ dictation: 'how are you', endAfter: ended.promise })
    const microphone = screen.getByTestId('composer-voice-button')

    await microphone.click()
    await expect.element(microphone).toHaveAttribute('data-state', 'recording')
    await microphone.click()
    await expect.element(screen.getByTestId('composer-voice-recording')).toHaveAttribute('data-phase', 'processing')
    await screen.getByTestId('composer-voice-cancel').click()
    ended.resolve()

    await expect.element(screen.getByTestId('composer-voice-recording')).not.toBeInTheDocument()
    expect(draft.value).toBe('Hello')
  })

  // https://github.com/moeru-ai/airi/pull/3223#discussion_r4411230359
  // A call hid the microphone, but the walkie-talkie bar stayed over the text field and blocked typing.
  it('closes the walkie-talkie bar when the host hides the microphone', async () => {
    localStorage.setItem('ui/chat/composer-voice-mode', 'walkie')
    const hidden = shallowRef(false)
    const { screen, covering } = await mountInput({ hidden: () => hidden.value })

    await screen.getByTestId('composer-voice-button').click()
    await expect.element(screen.getByTestId('composer-voice-hold')).toBeVisible()
    hidden.value = true

    await expect.element(screen.getByTestId('composer-voice-hold')).not.toBeInTheDocument()
    expect(covering.at(-1)).toBe(false)
  })

  it('opens the WeChat-style full-screen hold overlay in mobile-hold mode and sends audio on release', async () => {
    const { screen, commands } = await mountInput({ variant: 'mobile-hold', minHoldMs: 0 })
    const microphone = screen.getByTestId('composer-voice-button')
    await expect.element(microphone).toHaveAttribute('data-mode', 'mobile-hold')

    await microphone.click()
    const hold = screen.getByTestId('composer-voice-hold')
    await expect.element(hold).toBeVisible()

    hold.element().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 180, clientY: 700 }))
    await expect.poll(() => commands[0]).toMatchObject({ type: 'record', sessionId: 'alice' })

    const overlay = screen.getByTestId('mobile-voice-hold-overlay')
    await expect.element(overlay).toBeVisible()
    await expect.element(overlay).toHaveAttribute('data-zone', 'send')
    await expect.element(screen.getByTestId('mobile-voice-cancel-zone')).toBeVisible()
    await expect.element(screen.getByTestId('mobile-voice-transcribe-zone')).toBeVisible()
    await expect.element(screen.getByTestId('mobile-voice-send-zone')).toBeVisible()

    hold.element().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 180, clientY: 700 }))
    await expect.poll(() => commands.at(-1)).toMatchObject({ type: 'finish', send: true })
    await expect.element(overlay).not.toBeInTheDocument()
  })

  it('cancels the mobile hold recording when sliding up-left into the cancel zone', async () => {
    const { screen, commands } = await mountInput({ variant: 'mobile-hold', minHoldMs: 0 })

    await screen.getByTestId('composer-voice-button').click()
    const hold = screen.getByTestId('composer-voice-hold')
    hold.element().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 2, clientX: 180, clientY: 700 }))
    await expect.element(screen.getByTestId('mobile-voice-hold-overlay')).toBeVisible()

    hold.element().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, isPrimary: true, button: 0, pointerId: 2, clientX: 40, clientY: 560 }))
    await expect.element(screen.getByTestId('mobile-voice-hold-overlay')).toHaveAttribute('data-zone', 'cancel')
    await expect.element(screen.getByTestId('mobile-voice-cancel-zone')).toHaveAttribute('data-active', 'true')

    hold.element().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 2, clientX: 40, clientY: 560 }))
    await expect.poll(() => commands.at(-1)).toMatchObject({ type: 'discard' })
    await expect.element(screen.getByTestId('mobile-voice-hold-overlay')).not.toBeInTheDocument()
  })

  it('previews live ASR and inserts transcribed text when sliding up-right to To text', async () => {
    const { screen, commands, draft } = await mountInput({
      variant: 'mobile-hold',
      minHoldMs: 0,
      liveAudioTranscript: '帮我看看',
      audioTranscript: '帮我看看这个界面',
    })

    await screen.getByTestId('composer-voice-button').click()
    const hold = screen.getByTestId('composer-voice-hold')
    hold.element().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 3, clientX: 180, clientY: 700 }))
    await expect.element(screen.getByTestId('mobile-voice-hold-overlay')).toBeVisible()

    hold.element().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, isPrimary: true, button: 0, pointerId: 3, clientX: window.innerWidth - 40, clientY: 560 }))
    await expect.element(screen.getByTestId('mobile-voice-hold-overlay')).toHaveAttribute('data-zone', 'transcribe')
    await expect.element(screen.getByTestId('mobile-voice-hold-transcript')).toHaveTextContent('帮我看看')

    hold.element().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, isPrimary: true, button: 0, pointerId: 3, clientX: window.innerWidth - 40, clientY: 560 }))
    await expect.poll(() => commands.at(-1)).toMatchObject({ type: 'transcribe' })
    await expect.poll(() => draft.value).toBe('Hello 帮我看看这个界面')
    // Returning to keyboard lets the user review or edit the transcribed text before sending.
    await expect.element(screen.getByTestId('composer-voice-hold')).not.toBeInTheDocument()
  })
})
