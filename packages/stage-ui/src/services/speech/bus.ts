import type { TurnRef } from '@proj-airi/core-agent'

import type { VoiceMessageSnapshot } from '../../libs/voice/voice-message'
import type { WakeWordPreparation } from '../../libs/voice/wake-word-detector'
import type { ChatToolReference } from '../../types/chat'

import { defineEventa, defineInvokeEventa } from '@moeru/eventa'
import { createContext as createBroadcastChannelContext } from '@moeru/eventa/adapters/broadcast-channel'

/** Snapshot served by the renderer that owns active speech playback. */
export interface SpeechOutputPlaybackState {
  /** Whether the output host is currently playing assistant speech. It turns false in the pause between two sentences. */
  speaking: boolean
  /**
   * Whether an open voice response already played audio. It stays true in the
   * pauses between sentences, and turns false when no response is open. Muted
   * speech, or a speech provider that returns no audio, keeps it false. The danmaku chat window keeps a spoken reply on screen until it
   * turns false.
   */
  voicing: boolean
}

/** Cross-renderer request for the active speech output host's playback state. */
export const speechOutputGetPlaybackState = defineInvokeEventa<SpeechOutputPlaybackState>('eventa:audio:speech:output:get-playback-state')
/** The output host sends its new playback state after `speaking` or `voicing` changes. */
export const speechOutputPlaybackStateChangedEvent = defineEventa<SpeechOutputPlaybackState>('eventa:audio:speech:output:playback-state-changed')

/**
 * Level of the assistant speech that plays now, from 0 (silence) to 1 (full scale), with the scale of `voiceInputLevel`.
 * The output host publishes it every 50 ms while a voice response plays audio, then one 0 when the response stops voicing.
 * The host reads it before the user volume, so a low volume does not change it.
 */
export const speechOutputLevel = defineEventa<{ level: number }>('eventa:audio:speech:output:level')

const BUS_CHANNEL_NAME = 'proj-airi:pipelines:outputs:speech'

let context: ReturnType<typeof createBroadcastChannelContext>['context'] | undefined
let channel: BroadcastChannel | undefined

function getChannel() {
  if (!channel)
    channel = new BroadcastChannel(BUS_CHANNEL_NAME)
  return channel
}

export function getSpeechBusContext() {
  if (!context)
    context = createBroadcastChannelContext(getChannel()).context
  return context
}

/** The audio host supplies identities for responses that still own output or generation. */
export const voiceGetTurns = defineInvokeEventa<readonly TurnRef[]>('eventa:voice:turns')

/** A newly mounted control requests a snapshot. The host also publishes each turn ownership change. */
export const voiceRequestTurns = defineEventa('eventa:voice:request-turns')
export const voiceTurnsChanged = defineEventa<readonly TurnRef[]>('eventa:voice:turns-changed')
/** Generation completion closes downstream speech even when a provider fails before the normal text-end hooks. */
export const voiceGenerationEnded = defineEventa<TurnRef & { status: 'finished' | 'cancelled' | 'failed' }>('eventa:voice:generation-ended')
/** A voice-submitted chat turn failed with HTTP 402 or insufficient credit, so the voice host pauses voice input. */
export const voicePaymentRequired = defineEventa<TurnRef & { automaticSessionId?: string }>('eventa:voice:payment-required')

/** External interruption stops named responses and waits for durable control receipts. */
export const voiceInterrupt = defineInvokeEventa<{ status: 'recorded' | 'failed' }, {
  turns: readonly TurnRef[]
  cause: string
}>('eventa:voice:interrupt')

/** Commands match one source window, producer, session, and turn. A closed producer cannot reopen. */
export type VoiceSpeechCommand = {
  /** Keeps producer IDs from different windows separate. */
  originId: string
  /** Matches later commands to the producer opened by this source. */
  producerId: string
  /** Prevents commands from affecting another conversation turn. */
  turn: TurnRef
} & (
  { type: 'open', purpose: string }
  | { type: 'text' | 'special', value: string }
  | { type: 'end' | 'finish' | 'flush' }
  | { type: 'cancel', reason: string }
)

export const voiceSpeechCommand = defineInvokeEventa<{ status: 'accepted' | 'closed' | 'finished' | 'cancelled' | 'interrupted' | 'failed' }, VoiceSpeechCommand>('eventa:voice:speech')

/** Editable presentation data crosses windows. Plugin context and audio resources stay in the host. */
export interface VoiceDraft {
  readonly id: string
  readonly sessionId: string
  readonly rawText: string
  text: string
  /** The host is sending the draft. A failed send clears this flag and keeps the draft. */
  readonly sending?: boolean
}

/** A snapshot replaces earlier presentation state. Commands still target the original request or draft identity. */
export interface VoiceHostSnapshot {
  readonly connected: boolean
  readonly microphone?: { readonly enabled: boolean, readonly ready: boolean, readonly error?: string }
  /** Preparation of the host's wake word detector. Settings in other windows read it from here. */
  readonly wakeWords?: { readonly preparation: WakeWordPreparation, readonly error?: string }
  readonly input?: {
    readonly requestId: string
    readonly sessionId: string
    readonly phase: 'pending' | 'capturing' | 'finalizing' | 'settled'
    readonly text: string
    /** Corrected transcript segments in spoken order. A segment that is not final can still change. */
    readonly segments: readonly { readonly id: string, readonly text: string, readonly final: boolean }[]
  }
  readonly drafts: readonly VoiceDraft[]
  readonly frontDraftId?: string
  readonly error?: string
}

/** A request ID identifies one recording control. Draft commands use a separate draft ID. */
export type VoiceInputCommand
  = {
    type: 'begin'
    requestId: string
    sessionId: string
    /**
     * Where the final transcript goes.
     * `draft` creates a voice draft, or sends it when Auto send is on.
     * `composer` creates no draft. The `end` result returns the text to the control that began the input.
     * @default 'draft'
     */
    target?: 'draft' | 'composer'
  }
  | { type: 'end' | 'cancel', requestId: string }
  /**
   * Cancels the input that the snapshot presents, also one that VAD or a wake word began.
   * A dismiss control, such as Escape in the desktop inlay, sends the `requestId` that it shows.
   * The host ignores the command when another input is presented now, so a stale control cannot cancel newer speech.
   */
  | { type: 'cancel-presented', requestId: string }
  | { type: 'edit-draft', draftId: string, text: string }
  | { type: 'send-draft' | 'discard-draft' | 'select-draft', draftId: string }

/**
 * The input host owns attempts and drafts. A follower cannot end another control's recording.
 * `text` is present only for `end` of a `composer` input that produced a transcript.
 */
export const voiceInputCommand = defineInvokeEventa<{ status: 'accepted' | 'closed', text?: string }, VoiceInputCommand>('eventa:voice:input-command')
export const voiceRequestSnapshot = defineEventa('eventa:voice:request-snapshot')
export const voiceSnapshotChanged = defineEventa<VoiceHostSnapshot>('eventa:voice:snapshot-changed')

/**
 * Microphone level while a control records or dictates, from 0 (silence) to 1 (full scale).
 * The host publishes it at the observation hop rate and stops when no control captures audio.
 */
export const voiceInputLevel = defineEventa<{ level: number }>('eventa:voice:input-level')

/**
 * A control asks the host to publish `voiceInputLevel` without recording, for example for a level meter in a menu.
 * The request lasts until `until`, a Unix time in milliseconds. The control renews it while the meter is visible,
 * so a closed window cannot keep the microphone open.
 */
export const voiceLevelMonitor = defineEventa<{ until: number }>('eventa:voice:level-monitor')

/** Recording commands address one session-owned voice message draft. */
export type VoiceMessageCommand
  = {
    type: 'record'
    id: string
    sessionId: string
    /** Message that the voice message replies to. The host captures it when recording starts. */
    replyToMessageId?: string
    /** Request tools of the window that started the recording. */
    tools?: ChatToolReference[]
  }
  | {
    type: 'finish'
    id: string
    /**
     * Sends the recording after encoding. A failed send keeps the recording `ready` with an error for retry.
     * @default false
     */
    send?: boolean
  }
  | {
    type: 'send'
    id: string
    /** Composer text that goes into the same user message as the recording. */
    text?: string
    /** The recipe that the owner picked in the `/` menu for the code word of `text`, for `ChatSendPayload.recipeId`. */
    recipeId?: string
  }
  | { type: 'transcribe', id: string }
  | { type: 'discard', id: string }

/** Completed media uses structured cloning. Live PCM stays on the audio host's source channel. */
export const voiceMessageCommand = defineInvokeEventa<{ status: 'accepted' | 'closed', text?: string }, VoiceMessageCommand>('eventa:voice:message-command')
export const voiceMessagesChanged = defineEventa<readonly VoiceMessageSnapshot[]>('eventa:voice:messages-changed')
export const voiceRequestMessages = defineEventa('eventa:voice:request-messages')
/**
 * A voice message left the chat after its submit, because the transcriber recognized no speech in it.
 * The control that recorded it reports `error`.
 */
export const voiceMessageDropped = defineEventa<{ id: string, sessionId: string, error: string }>('eventa:voice:message-dropped')

/**
 * A window that needs the microphone alone, for example for a voiceprint enrollment, holds a capture lease.
 * While any lease holds, the voice host begins no input and records no voice message, and it ends the ones that run.
 * The holder renews the lease before `until`, a Unix time in milliseconds, and sends `until: 0` to release it.
 * A lease that nobody renews ends at `until`, so a closed window cannot keep the voice host paused.
 */
export const voiceCaptureLease = defineEventa<{ id: string, until: number }>('eventa:voice:capture-lease')
