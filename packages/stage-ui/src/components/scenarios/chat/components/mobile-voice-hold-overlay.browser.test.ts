import type { MobileVoiceHoldZone } from '../composables/mobile-voice-hold-gesture'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it } from 'vitest'
import { render } from 'vitest-browser-vue'
import { page } from 'vitest/browser'
import { defineComponent, h, ref } from 'vue'
import { createI18n } from 'vue-i18n'

import MobileVoiceHoldOverlay from './mobile-voice-hold-overlay.vue'
import UserItem from './user-item.vue'

import { getSpeechBusContext, voiceMessagesChanged } from '../../../../services/speech/bus'

import '@unocss/reset/tailwind.css'
import 'virtual:uno.css'

const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  getSpeechBusContext().emit(voiceMessagesChanged, [])
  localStorage.clear()
})

function renderOverlay(initial: { zone?: MobileVoiceHoldZone, transcript?: string } = {}) {
  const zone = ref<MobileVoiceHoldZone>(initial.zone ?? 'send')
  const transcript = ref(initial.transcript ?? '')
  const Harness = defineComponent({
    setup: () => () => h(MobileVoiceHoldOverlay, {
      open: true,
      zone: zone.value,
      phase: 'recording',
      level: 0.4,
      elapsed: '0:04',
      transcript: transcript.value,
      transcriptionConfigured: true,
    }),
  })
  const view = render(Harness, {
    global: { plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  })
  cleanups.push(() => view.unmount())
  return { view, zone, transcript }
}

function renderVoiceUserItem(options: { id: string, storedTranscript?: string }) {
  const pinia = createPinia()
  setActivePinia(pinia)
  cleanups.push(() => disposePinia(pinia))

  const view = render(UserItem, {
    props: {
      label: 'You',
      message: {
        id: options.id,
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: '', format: 'wav' } }],
        ...(options.storedTranscript ? { audioTranscripts: [options.storedTranscript] } : {}),
      },
    },
    global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  })
  cleanups.push(() => view.unmount())
  return view
}

describe('mobileVoiceHoldOverlay', () => {
  it('animates capsule pixel dimensions across zones and transcript growth while keeping waveform and duration visible', async () => {
    const { zone, transcript } = renderOverlay({ zone: 'send', transcript: '' })

    const capsule = page.getByTestId('mobile-voice-hold-capsule')
    const time = page.getByTestId('mobile-voice-hold-time')
    await expect.element(capsule).toBeVisible()
    await expect.element(time).toBeVisible()

    const compactWidth = Number.parseFloat((capsule.element() as HTMLElement).style.width)
    const compactHeight = Number.parseFloat((capsule.element() as HTMLElement).style.height)
    expect(compactWidth).toBe(256)
    expect(compactHeight).toBe(64)

    zone.value = 'transcribe'
    transcript.value = 'First line'
    await expect.poll(() => Number.parseFloat((capsule.element() as HTMLElement).style.width)).toBeGreaterThan(compactWidth)
    await expect.poll(() => Number.parseFloat((capsule.element() as HTMLElement).style.height)).toBeGreaterThan(compactHeight)
    const singleLineHeight = Number.parseFloat((capsule.element() as HTMLElement).style.height)

    transcript.value = 'First line that keeps growing across several wrapped lines so the measured capsule height expands smoothly with incoming live transcription text.'
    await expect.poll(() => Number.parseFloat((capsule.element() as HTMLElement).style.height)).toBeGreaterThan(singleLineHeight)
    await expect.element(time).toBeVisible()

    zone.value = 'cancel'
    await expect.poll(() => Number.parseFloat((capsule.element() as HTMLElement).style.width)).toBe(compactWidth)
    await expect.poll(() => Number.parseFloat((capsule.element() as HTMLElement).style.height)).toBe(compactHeight)
    await expect.element(time).toBeVisible()
  })

  it('renders live hold transcript through PoppinText grapheme spans', async () => {
    renderOverlay({ zone: 'transcribe', transcript: 'Hello' })

    const transcriptEl = page.getByTestId('mobile-voice-hold-transcript')
    await expect.element(transcriptEl).toHaveTextContent('Hello')
    await expect.poll(() => transcriptEl.element().querySelectorAll('span > span').length).toBe(5)
  })
})

describe('userItem voice transcript rendering', () => {
  it('renders live streaming voice transcripts through PoppinText', async () => {
    const liveView = renderVoiceUserItem({ id: 'voice-live-1' })
    getSpeechBusContext().emit(voiceMessagesChanged, [{
      id: 'voice-live-1',
      sessionId: 'alice',
      phase: 'transcribing',
      transcript: 'Live',
    }])

    const liveTranscript = liveView.getByTestId('voice-message-transcript')
    await expect.element(liveTranscript).toHaveTextContent('Live')
    await expect.poll(() => liveTranscript.element().querySelectorAll('span > span').length).toBe(4)
  })

  it('preserves ordinary plain text rendering for stored voice transcripts', async () => {
    const storedView = renderVoiceUserItem({ id: 'voice-stored-1', storedTranscript: 'Stored' })
    const storedTranscript = storedView.getByTestId('voice-message-transcript')
    await expect.element(storedTranscript).toHaveTextContent('Stored')
    expect(storedTranscript.element().querySelectorAll('span').length).toBe(0)
  })
})
