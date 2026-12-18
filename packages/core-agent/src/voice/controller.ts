import type { AudioInput, AudioPlayback, AudioRange, PlaybackReceipt } from '@proj-airi/pipelines-audio'

import type { SpeechInputAttemptOwner } from './input/attempt'
import type { SpeechInputPorts } from './input/ports'
import type { TranscriptEdit, WriteResult } from './input/transcript'
import type { BeginSpeechInput, SpeakerEvidence } from './input/types'
import type { Interruption, VoiceInterruptionEvent } from './interruption'
import type { SpeechOutput } from './output/response'
import type { VoicePlugin, VoicePluginHandle, VoicePluginSettings } from './plugins/types'
import type { VoiceEventContext } from './policy/engine'
import type { VoiceCommand } from './policy/types'
import type { TurnRef } from './turn'

import { createContext } from '@moeru/eventa'
import { nanoid } from 'nanoid/non-secure'

import { errorFromCause } from '../utils/error'
import { SpeechInputAttempt } from './input/attempt'
import { VoiceResponse } from './output/response'
import { VoicePlugins } from './plugins/registry'
import { VoicePolicy } from './policy/engine'
import { inputBegunEvent, inputCapturingEvent, inputFinalizingEvent, inputSettledEvent, inputTranscriptEvent } from './policy/events'
import { turnKey } from './turn'

/**
 * Only external source, provider, and persistence boundaries are injected.
 *
 * `TNode` is the node type of the platform audio graph of `playback`, for example `AudioNode` in a browser.
 */
export interface VoiceControllerOptions<TNode = never> extends SpeechInputPorts {
  readonly onError?: (event: { stage: string, error: Error }) => void
  /** Shared input. Attempts and plugins subscribe to it. The controller never closes it. */
  readonly audio?: AudioInput
  /**
   * The playback of the speech. Output plugins observe it and connect graph nodes to it. The controller never closes it.
   * Responses still play through the playback of their `speech` output.
   */
  readonly playback?: AudioPlayback<TNode>
  readonly speech?: (turn: TurnRef) => SpeechOutput
  /** Persistence retries must reuse eventId. This is an agent control event, not a chat message. */
  readonly recordInterruption?: (event: VoiceInterruptionEvent) => Promise<{ status: 'acknowledged' | 'queued' | 'failed' }>
  /** @default 100. Playback uses its audio clock to apply this fade. */
  readonly fadeMs?: number
  /**
   * After an input ends, its provider must close the transcript within this time. Otherwise the input fails at the
   * `transcription` stage and submits nothing. A provider that transcribes only after the audio ends, for example a
   * file upload, uses this time for the whole request.
   *
   * @default 30_000
   */
  readonly transcriptionTimeoutMs?: number
}

interface TurnInterruption {
  readonly eventId: string
  readonly turn: TurnRef
  readonly cause: string
  readonly silence: Promise<PlaybackReceipt>
  /** Whether `recordInterruption` records it. See `openResponse`. */
  readonly recorded: boolean
  notification?: Promise<Awaited<Interruption['done']>['notifications'][number]>
}

/** Coordinates input admission and downstream completion without owning browser or provider APIs. */
export class VoiceController<TNode = never> {
  /**
   * Voice events: input lifecycle and plugin signals. Projections, such as UI state and traces, subscribe here.
   * Rules decide from the same events. A host can link this context to another process or a server.
   */
  readonly events: VoiceEventContext = createContext()
  private readonly policy = new VoicePolicy(this.events, {
    execute: command => this.execute(command),
    contextRevision: sessionId => this.options.conversationContext?.(sessionId).revision ?? 0,
    onError: error => this.reportError('policy', error),
  })

  private readonly plugins = new VoicePlugins<TNode>({
    activeInput: () => this.current,
    audio: () => this.audioInput,
    playback: () => this.currentPlayback,
    beginInput: options => this.beginInput(options),
    cancelInput: (id, reason) => this.cancelInput(id, reason),
    interrupt: options => this.interrupt(options),
    reportError: (stage, cause) => this.reportError(stage, cause),
    policy: this.policy,
    conversationContext: sessionId => this.options.conversationContext?.(sessionId) ?? { revision: 0, messages: [] },
  })

  private readonly inputListeners = new Set<(attempt: SpeechInputAttempt) => void>()
  private current: SpeechInputAttempt | undefined
  private readonly attempts = new Map<string, SpeechInputAttempt>()
  private audioInput: AudioInput | undefined
  private currentPlayback: AudioPlayback<TNode> | undefined
  private closing: Promise<void> | undefined
  private readonly responses = new Map<string, VoiceResponse>()
  /**
   * Turn keys stay here after their response closes, so a late producer cannot reopen finished speech.
   * The set holds one short key per turn and clears when the controller closes.
   */
  private readonly usedTurns = new Set<string>()
  /** The responses that no chat turn holds, whose interruption only stops the playback. A closed response leaves with them. */
  private readonly unrecordedResponses = new WeakSet<VoiceResponse>()
  private readonly interruptions = new Map<string, TurnInterruption>()

  /** Every attempt receives the same narrow view of this controller. */
  private readonly inputOwner: SpeechInputAttemptOwner

  constructor(private readonly options: VoiceControllerOptions<TNode>) {
    if (options.transcriptionTimeoutMs !== undefined && (!Number.isFinite(options.transcriptionTimeoutMs) || options.transcriptionTimeoutMs < 0))
      throw new Error('Transcription timeout must be finite and nonnegative')
    this.audioInput = options.audio
    this.currentPlayback = options.playback
    this.inputOwner = {
      options,
      transcriptionTimeoutMs: options.transcriptionTimeoutMs ?? 30_000,
      audio: () => this.audioInput,
      interrupt: request => this.interrupt(request),
      createPlugins: (attempt, input) => this.plugins.input(attempt, input),
      seal: attempt => this.sealInput(attempt),
      reportError: (stage, error) => this.reportError(stage, error),
    }
  }

  get audio(): AudioInput | undefined {
    return this.audioInput
  }

  /** Diagnostics cannot take ownership of a domain operation's completion. */
  private reportError(stage: string, cause: unknown) {
    const error = errorFromCause(cause, 'Voice operation failed')
    try {
      if (this.options.onError)
        this.options.onError({ stage, error })
      else
        console.error(`[VoiceController] ${stage}`, error)
    }
    catch (diagnosticError) {
      console.error('[VoiceController] Diagnostic handler failed', diagnosticError)
    }
  }

  get activeInput(): SpeechInputAttempt | undefined {
    return this.current
  }

  get playback(): AudioPlayback<TNode> | undefined {
    return this.currentPlayback
  }

  use(plugin: VoicePlugin<TNode>, settings?: VoicePluginSettings): VoicePluginHandle {
    if (this.closing)
      throw new Error('Voice controller is closed')
    return this.plugins.use(plugin, settings)
  }

  /** Observers see pending input immediately, including attempts opened by signal plugins. */
  onInput(listener: (attempt: SpeechInputAttempt) => void): () => void {
    if (this.closing)
      throw new Error('Voice controller is closed')
    this.inputListeners.add(listener)
    return () => this.inputListeners.delete(listener)
  }

  beginInput(options: BeginSpeechInput): SpeechInputAttempt {
    if (this.closing)
      throw new Error('Voice controller is closed')
    this.current?.cancel('Replaced by a new input')

    const attempt = new SpeechInputAttempt(this.inputOwner, options)
    this.current = attempt
    this.attempts.set(attempt.id, attempt)
    for (const listener of this.inputListeners) {
      try {
        listener(attempt)
      }
      catch (error) {
        this.reportError('input-observer', error)
      }
    }

    void attempt.done.then(() => this.attempts.delete(attempt.id))
    this.publishLifecycle(attempt, options)
    void attempt.start()
    return attempt
  }

  /** Triggering workflow: attempt state and transcript → lifecycle events → rules and projections. */
  private publishLifecycle(attempt: SpeechInputAttempt, options: BeginSpeechInput) {
    const inputId = attempt.id
    void this.events.emit(inputBegunEvent, { inputId, sessionId: attempt.sessionId, start: options.start, ...(options.cause ? { cause: options.cause } : {}) })
    let stopTranscript: (() => void) | undefined
    let text = ''
    // `subscribe` calls the listener at once with the pending state, so `stopState` exists before a settled state.
    const stopState = attempt.subscribe((state) => {
      if (state.phase === 'capturing' && !stopTranscript) {
        void this.events.emit(inputCapturingEvent, { inputId, from: state.from })
        stopTranscript = attempt.input?.subscribe((document) => {
          // Rules read provider text. A document version without a text change, for example speaker evidence, is skipped.
          if (document.raw.text === text)
            return
          text = document.raw.text
          void this.events.emit(inputTranscriptEvent, { inputId, text })
        })
      }
      if (state.phase === 'finalizing')
        void this.events.emit(inputFinalizingEvent, { inputId })
      if (state.phase === 'settled') {
        stopTranscript?.()
        stopState()
        void this.events.emit(inputSettledEvent, { inputId, outcome: state.outcome })
      }
    })
  }

  /** Runs a rule command. A command for an input that already settled does nothing. */
  private execute(command: VoiceCommand) {
    switch (command.type) {
      case 'begin':
        this.beginInput(command.input)
        return
      case 'seal':
        void this.attempts.get(command.inputId)?.end()
        return
      case 'cancel':
        this.attempts.get(command.inputId)?.cancel(command.reason)
        return
      case 'interrupt':
        this.interrupt({ turns: command.turns, cause: command.cause })
    }
  }

  cancelInput(inputId: string, reason: string): 'cancelled' | 'closed' {
    const attempt = this.attempts.get(inputId)
    if (!attempt)
      return 'closed'
    attempt.cancel(reason)
    return 'cancelled'
  }

  updateSpeakerEvidence(inputId: string, evidence: { range: AudioRange, value: Omit<SpeakerEvidence, 'revision'> }): WriteResult {
    const attempt = this.attempts.get(inputId)
    if (!attempt?.input || attempt.input.closed)
      return { status: 'rejected', reason: 'closed' }
    if (!attempt.acceptsEvidence(evidence.range))
      return { status: 'rejected', reason: 'stale' }
    return attempt.input.updateSpeakers(evidence.value)
  }

  correctInput(inputId: string, edits: readonly TranscriptEdit[]): WriteResult {
    const input = this.attempts.get(inputId)?.input
    if (!input || input.closed)
      return { status: 'rejected', reason: 'closed' }
    return input.patch('user', { edits, evidenceIds: [] }, true)
  }

  /**
   * Opens the response of a turn, or returns the open one.
   * `after` names responses that play first. The new response synthesizes at once, and plays after they close.
   * `recorded: false` opens a response that no chat turn holds, for example a line that a card says. Its interruption
   * stops the playback and is acknowledged here, without `recordInterruption`.
   */
  openResponse(turn: TurnRef, options: { after?: readonly TurnRef[], recorded?: boolean } = {}): VoiceResponse {
    if (this.closing)
      throw new Error('Voice controller is closed')
    const key = turnKey(turn)
    const existing = this.responses.get(key)
    if (existing)
      return existing
    if (this.usedTurns.has(key))
      throw new Error('Response turn identity is already used')
    if (!this.options.speech)
      throw new Error('Speech output is not configured')

    const earlier = (options.after ?? []).flatMap((other) => {
      const signal = this.responses.get(turnKey(other))?.closedSignal
      return signal && !signal.aborted
        ? [new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))]
        : []
    })
    const response = new VoiceResponse(turn, this.options.speech(turn), () => this.responses.delete(key), Promise.all(earlier))
    this.usedTurns.add(key)
    if (options.recorded === false)
      this.unrecordedResponses.add(response)
    this.responses.set(key, response)
    this.plugins.output(response)
    return response
  }

  interrupt(options: { turns: readonly TurnRef[], cause: string }): Interruption {
    const id = nanoid()
    const fadeMs = this.options.fadeMs ?? 100
    const unique = new Map(options.turns.map(turn => [turnKey(turn), Object.freeze({ ...turn })]))
    const targets = [...unique.entries()]

    const pending = targets.map(([key, turn]) => {
      const response = this.responses.get(key)
      let record = this.interruptions.get(key)
      if (!record && response && !response.closed) {
        record = { eventId: nanoid(), turn, cause: options.cause, silence: response.interrupt(options.cause, fadeMs), recorded: !this.unrecordedResponses.has(response) }
        this.interruptions.set(key, record)
      }

      const silence = record?.silence ?? response?.interrupt(options.cause, fadeMs)
      if (silence) {
        const result = silence.then(playback => ({ turn, status: playback.status, playback, ...(playback.status === 'failed' ? { error: playback.error } : {}) }))
        return { record, result, known: true }
      }

      // A finished response released its playback group. It is already silent, so there is nothing to record.
      if (this.usedTurns.has(key))
        return { record, result: Promise.resolve({ turn, status: 'silent' as const }), known: true }

      return { record, result: Promise.resolve({ turn, status: 'failed' as const, error: new Error('Unknown response turn') }), known: false }
    })

    const silenced = Promise.all(pending.map(target => target.result))
    const notifications = pending.flatMap(target => target.record ? [this.notifyInterruption(target.record)] : [])
    const done = Promise.all(notifications).then((results) => {
      const failed = pending.some(target => !target.known) || results.some(item => item.status === 'failed')
      return { status: failed ? 'failed' as const : 'recorded' as const, notifications: results }
    })

    return { id, silenced, done }
  }

  /** Triggering workflow: {@link interrupt} → per-turn record → recordInterruption persistence acknowledgment. */
  private notifyInterruption(record: TurnInterruption): NonNullable<TurnInterruption['notification']> {
    if (record.notification)
      return record.notification
    const pending = (async () => {
      const playback = await record.silence
      if (!record.recorded)
        return { turn: record.turn, eventId: record.eventId, status: 'acknowledged' as const }
      try {
        if (!this.options.recordInterruption)
          return { turn: record.turn, eventId: record.eventId, status: 'failed' as const }
        const receipt = await this.options.recordInterruption({ eventId: record.eventId, turn: record.turn, cause: record.cause, playback })
        return { turn: record.turn, eventId: record.eventId, status: receipt.status }
      }
      catch (cause) {
        this.reportError('interruption', cause)
        return { turn: record.turn, eventId: record.eventId, status: 'failed' as const }
      }
    })()

    record.notification = pending
    void pending.then((result) => {
      if (result.status === 'failed' && record.notification === pending)
        record.notification = undefined
      else if (result.status !== 'failed' && record.notification === pending)
        this.interruptions.delete(turnKey(record.turn))
    })
    return pending
  }

  /**
   * Switches future inputs and plugin observations to another shared input, for example after a device change.
   * Active attempts cancel, because their frame coordinates belong to the old source. Responses continue.
   */
  replaceAudio(audio: AudioInput | undefined) {
    if (this.closing)
      throw new Error('Voice controller is closed')
    if (audio === this.audioInput)
      return

    for (const attempt of this.attempts.values())
      attempt.cancel('Audio input replaced')
    this.audioInput = audio
    this.plugins.replaceAudio()
  }

  /**
   * Switches plugin output observations and graph connections to another playback, for example after the stage remounts.
   * Open responses keep the playback that they started with.
   */
  replacePlayback(playback: AudioPlayback<TNode> | undefined) {
    if (this.closing)
      throw new Error('Voice controller is closed')
    if (playback === this.currentPlayback)
      return

    this.currentPlayback = playback
    this.plugins.replacePlayback()
  }

  private sealInput(attempt: SpeechInputAttempt) {
    if (this.current === attempt)
      this.current = undefined
  }

  close(): Promise<void> {
    if (this.closing)
      return this.closing
    for (const attempt of this.attempts.values())
      attempt.cancel('Voice controller closed')
    this.inputListeners.clear()

    for (const response of this.responses.values())
      response.cancel('Voice controller closed')

    // Attempts and plugins end their own input subscriptions. The shared input stays with its owner.
    const responsesClosed = [...this.responses.values()].map(response => response.finish())
    this.closing = Promise.all([this.plugins.close(), ...responsesClosed]).then(() => {}).finally(() => {
      this.policy.close()
      this.responses.clear()
      this.interruptions.clear()
      this.usedTurns.clear()
    })
    return this.closing
  }
}
